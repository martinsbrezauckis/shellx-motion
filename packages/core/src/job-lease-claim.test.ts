import { mkdtemp, open, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";

import { LocalMotionJobGovernor } from "./job-governor";
import { MotionJobLeaseDirectory } from "./job-lease";
import { MotionJobLeaseRunStorage } from "./job-lease-run-storage";

vi.mock("node:process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:process")>();
  return { ...actual, platform: "win32" };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, open: vi.fn(actual.open), rename: vi.fn(actual.rename), rm: vi.fn(actual.rm) };
});

const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const request = { jobId: "job-waiting", lane: "ffmpeg", operation: "render.final", limit: 1, retainPending: true } as const;
const roots: string[] = [];

afterEach(async () => {
  vi.resetAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("keeps a second claim on the same nonce safe during the first claim's rollback", async () => {
  const leaseRoot = await scratchLeaseRoot();
  const firstView = new MotionJobLeaseDirectory({ leaseRoot });
  const secondView = new MotionJobLeaseDirectory({ leaseRoot });
  const run = (await firstView.announce(request))!;
  const verifying = deferred();
  const resume = deferred();
  const readLive = firstView.readLiveLeases.bind(firstView);
  vi.spyOn(firstView, "readLiveLeases")
    .mockImplementationOnce(readLive)
    .mockImplementationOnce(async () => {
      verifying.resolve();
      await resume.promise;
      return [];
    });

  const older = firstView.claim({ ...request, run });
  await Promise.race([verifying.promise, older]);
  const newer = secondView.claim({ ...request, run });
  // Give an unqueued claim a chance to verify while the older claim is paused.
  await Promise.race([newer, delay(250)]);
  resume.resolve();

  await expect(older).resolves.toMatchObject({ admitted: false, machineWide: true });
  await expect(newer).resolves.toMatchObject({ admitted: true, machineWide: true });
  await expect(secondView.readLiveLeases()).resolves.toMatchObject([{ ...run, admitted: true }]);
});

it("retries the same nonce through the governor after verification stays temporarily unreadable", async () => {
  const leaseRoot = await scratchLeaseRoot();
  const leases = new MotionJobLeaseDirectory({ leaseRoot });
  let now = 1_000;
  // Leave time for the simulated verification failures and the successful claim that follows.
  const governor = new LocalMotionJobGovernor({
    maxConcurrentJobs: 1, maxQueueDepth: 2, maxQueueWaitMs: 2_000, maxWallClockMs: 1_000,
    minFreeScratchBytes: 100, scratchReservationBytes: 50, maxProcessTreeRssBytes: 64 * 1024 * 1024, rssPollIntervalMs: 25
  }, { leases, now: () => now, freeScratchBytes: async () => 1_000 });
  vi.mocked(rename).mockImplementationOnce(fs.rename).mockImplementationOnce(async (source, target) => {
    await fs.rename(source, target);
    for (let attempt = 0; attempt < 6; attempt++) vi.mocked(open).mockRejectedValueOnce(fsError("EBUSY"));
  });
  const claimRun = leases.claim.bind(leases);
  const claim = vi.spyOn(leases, "claim").mockImplementation(async (input) => {
    now += 350;
    return await claimRun(input);
  });
  const operation = vi.fn(async () => "rendered");

  await expect(governor.run({ ...request, scratchRoot: join(leaseRoot, "..", "render") }, operation))
    .resolves.toMatchObject({ value: "rendered" });
  expect(operation).toHaveBeenCalledTimes(1);
  expect(claim.mock.calls.length).toBeGreaterThan(1);
  expect(new Set(claim.mock.calls.map(([input]) => input.run?.runNonce)).size).toBe(1);
  expect(claim.mock.calls[0]?.[0].run).toBeDefined();
  expect(leases.isDegraded).toBe(false);
  await expect(leases.readLiveLeases()).resolves.toEqual([]);
});

it("restores pending after verification detects another holder and the next lease read would fail", async () => {
  const leaseRoot = await scratchLeaseRoot();
  const leases = new MotionJobLeaseDirectory({ leaseRoot });
  const peer = new MotionJobLeaseDirectory({ leaseRoot });
  const run = (await leases.announce(request))!;
  const readLive = leases.readLiveLeases.bind(leases);
  const snapshot = vi.spyOn(leases, "readLiveLeases").mockImplementationOnce(readLive);
  snapshot.mockImplementationOnce(async () => {
    await peer.announce({ ...request, jobId: "job-peer", admitted: true });
    const records = await readLive();
    for (let attempt = 0; attempt < 3; attempt++) vi.mocked(open).mockRejectedValueOnce(fsError("EBUSY"));
    return records;
  });

  await expect(leases.claim({ ...request, run })).resolves.toMatchObject({ admitted: false, machineWide: true, run });
  const path = new MotionJobLeaseRunStorage(leaseRoot, process.pid).recordPath(run);
  expect(JSON.parse(await fs.readFile(path, "utf8"))).toMatchObject({ ...run, admitted: false });
});

it.each(["promotion", "rollback"])("keeps coordination when its own run disappears before %s", async (phase) => {
  const leaseRoot = await scratchLeaseRoot();
  const leases = new MotionJobLeaseDirectory({ leaseRoot });
  const run = (await leases.announce(request))!;
  const path = new MotionJobLeaseRunStorage(leaseRoot, process.pid).recordPath(run);
  const readLive = leases.readLiveLeases.bind(leases);
  const snapshot = vi.spyOn(leases, "readLiveLeases");
  const removeAfterSnapshot = async () => {
    const records = await readLive();
    await fs.rm(dirname(path), { recursive: true });
    return records;
  };
  if (phase === "promotion") {
    snapshot.mockImplementationOnce(removeAfterSnapshot);
  } else {
    snapshot.mockImplementationOnce(readLive).mockImplementationOnce(async () => {
      const peer = new MotionJobLeaseDirectory({ leaseRoot });
      await peer.announce({ ...request, jobId: "job-peer", admitted: true });
      return await removeAfterSnapshot();
    });
  }

  await expect(leases.claim({ ...request, run })).resolves.toMatchObject({ admitted: false, machineWide: true, run: null });
  expect(leases.isDegraded).toBe(false);
  await expect(leases.claim({ ...request, jobId: "job-next" })).resolves.toMatchObject({ machineWide: true });
});

it("uses the local fallback when the filesystem refuses rollback and release", async () => {
  const leaseRoot = await scratchLeaseRoot();
  const leases = new MotionJobLeaseDirectory({ leaseRoot });
  const run = (await leases.announce(request))!;
  const readLive = leases.readLiveLeases.bind(leases);
  vi.spyOn(leases, "readLiveLeases").mockImplementationOnce(readLive).mockResolvedValueOnce([]);
  vi.mocked(rename).mockImplementationOnce(fs.rename).mockRejectedValue(fsError("ENOSPC"));
  vi.mocked(rm).mockRejectedValue(fsError("EACCES"));

  await expect(leases.claim({ ...request, run })).resolves.toMatchObject({ admitted: true, machineWide: false, run: null });
  expect(leases.isDegraded).toBe(true);
});

it.each([true, false])("converges when two holders repeat at limit one with retainPending=%s", async (retainPending) => {
  const leaseRoot = await scratchLeaseRoot();
  const first = new MotionJobLeaseDirectory({ leaseRoot });
  const second = new MotionJobLeaseDirectory({ leaseRoot });
  const firstInput = { ...request, jobId: "job-first", retainPending };
  const secondInput = { ...firstInput, jobId: "job-second" };
  const firstRun = (await first.announce({ ...firstInput, admitted: true }))!;
  const secondRun = (await second.announce({ ...secondInput, admitted: true }))!;

  for (let round = 0; round < 3; round++) {
    await expect(first.claim({ ...firstInput, run: firstRun })).resolves.toMatchObject({ admitted: false, machineWide: true });
    await second.claim({ ...secondInput, run: secondRun });
  }
  const live = await first.readLiveLeases();
  expect(live).toHaveLength(retainPending ? 2 : 1);
  expect(live).toContainEqual(expect.objectContaining({ ...secondRun, admitted: true }));
  if (retainPending) {
    expect(live).toContainEqual(expect.objectContaining({ ...firstRun, admitted: false }));
    await first.release(firstRun);
  }

  await second.release(secondRun);
  const third = new MotionJobLeaseDirectory({ leaseRoot });
  await expect(third.claim({ ...request, jobId: "job-third" })).resolves.toMatchObject({ admitted: true, machineWide: true });
});

it("keeps exactly one unchanged admission after a successful repeat claim", async () => {
  const leaseRoot = await scratchLeaseRoot();
  const leases = new MotionJobLeaseDirectory({ leaseRoot });
  const first = await leases.claim(request);
  expect(first).toMatchObject({ admitted: true, machineWide: true });
  const [record] = await leases.readLiveLeases();

  await expect(leases.claim({ ...request, run: first.run! })).resolves.toMatchObject({ admitted: true, machineWide: true, run: first.run });
  await expect(leases.readLiveLeases()).resolves.toStrictEqual([record]);
});

it.each(["run", "root", "temporary file"] as const)("classifies promotion rename ENOENT after the %s disappears", async (missing) => {
  const leaseRoot = await scratchLeaseRoot();
  const leases = new MotionJobLeaseDirectory({ leaseRoot });
  const run = (await leases.announce(request))!;
  const runDirectory = dirname(new MotionJobLeaseRunStorage(leaseRoot, process.pid).recordPath(run));
  vi.mocked(rename).mockImplementationOnce(async (source, target) => {
    const removed = { run: runDirectory, root: leaseRoot, "temporary file": source };
    await fs.rm(removed[missing], { recursive: missing !== "temporary file" });
    await fs.rename(source, target);
  });

  const runGone = missing === "run";
  await expect(leases.claim({ ...request, run })).resolves.toMatchObject({ admitted: !runGone, machineWide: runGone, run: null });
  expect(leases.isDegraded).toBe(!runGone);
});

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function scratchLeaseRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-lease-claim-"));
  roots.push(root);
  return join(root, "leases");
}

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

import { lstat, mkdtemp, open, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LEASE_STALE_AFTER_MS, MotionJobLeaseDirectory } from "./job-lease";
import {
  LEASE_RECORD_UNSETTLED,
  MotionJobLeaseRunStorage,
  readMotionJobLeaseRecordSettling,
  writeMotionJobLeaseJsonAtomic
} from "./job-lease-run-storage";

const host = vi.hoisted(() => ({ platform: "win32" as NodeJS.Platform }));

vi.mock("node:process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:process")>();
  return { ...actual, get platform() { return host.platform; } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open), rename: vi.fn(actual.rename), rm: vi.fn(actual.rm) };
});

vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn(async () => {}) };
});
const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const roots: string[] = [];
afterEach(async () => {
  host.platform = "win32";
  vi.resetAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("replacing a lease record", () => {
  it.each(["EPERM", "EACCES", "EBUSY"])("retries Windows %s twice and publishes the update", async (code) => {
    const path = await leaseFile();
    vi.mocked(rename).mockRejectedValueOnce(fsError(code)).mockRejectedValueOnce(fsError(code));

    await writeMotionJobLeaseJsonAtomic(path, { updated: true }, process.pid);

    expect(rename).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    await expect(fs.readFile(path, "utf8")).resolves.toBe('{"updated":true}\n');
    await expect(readdir(dirname(path))).resolves.toEqual(["lease.json"]);
  });

  it("bounds retries for persistent Windows EPERM and rethrows the first error", async () => {
    const path = await leaseFile();
    const original = fsError("EPERM");
    vi.mocked(rename).mockRejectedValueOnce(original).mockRejectedValue(fsError("EPERM"));

    await expect(writeMotionJobLeaseJsonAtomic(path, { updated: true }, process.pid)).rejects.toBe(original);

    const delays = vi.mocked(sleep).mock.calls.map(([ms]) => ms ?? 0);
    expect(delays).toEqual([10, 20, 40, 80, 160, 320]);
    expect(delays.reduce((total, ms) => total + ms, 0)).toBeLessThanOrEqual(1_000);
    expect(rename).toHaveBeenCalledTimes(delays.length + 1);
    await expect(fs.readFile(path, "utf8")).resolves.toBe("{}");
    await expect(readdir(dirname(path))).resolves.toEqual(["lease.json"]);
  });

  it("stops on a later non-retryable Windows rename error and propagates it", async () => {
    const path = await leaseFile();
    const later = fsError("ENOENT");
    vi.mocked(rename).mockRejectedValueOnce(fsError("EPERM")).mockRejectedValueOnce(later);

    await expect(writeMotionJobLeaseJsonAtomic(path, { updated: true }, process.pid)).rejects.toBe(later);

    expect(rename).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledExactlyOnceWith(10);
    await expect(fs.readFile(path, "utf8")).resolves.toBe("{}");
    await expect(readdir(dirname(path))).resolves.toEqual(["lease.json"]);
  });

  it.each([
    ["linux", "EPERM"],
    ["darwin", "EPERM"],
    ["win32", "ENOENT"]
  ] as const)("fails immediately on %s with %s", async (platform, code) => {
    host.platform = platform;
    const path = await leaseFile();
    const original = fsError(code);
    vi.mocked(rename).mockRejectedValueOnce(original);

    await expect(writeMotionJobLeaseJsonAtomic(path, {}, process.pid)).rejects.toBe(original);

    expect(rename).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    await expect(readdir(dirname(path))).resolves.toEqual(["lease.json"]);
  });
});

describe("reading a lease record during Windows sharing contention", () => {
  it("keeps an unsettled entry through production enumeration and counts it on recovery", async () => {
    const { path, root, record, entry } = await liveLease();
    const directory = new MotionJobLeaseDirectory({ leaseRoot: root, now: () => record.heartbeatAtMs });
    const read = fsError("EBUSY");
    vi.mocked(open).mockRejectedValueOnce(read).mockRejectedValueOnce(read).mockRejectedValueOnce(read);

    await expect(directory.readLiveLeases()).resolves.toEqual([]);
    expect(open).toHaveBeenCalledTimes(3);
    await expect(readdir(root)).resolves.toEqual([entry]);
    await expect(fs.lstat(path)).resolves.toBeDefined();
    await expect(directory.readLiveLeases()).resolves.toEqual([record]);
  });

  it("retains persistently busy modern and legacy entries past the stale cutoff", async () => {
    const { path, root, storage, record, entry } = await liveLease();
    const now = 120_000;
    const directory = new MotionJobLeaseDirectory({ leaseRoot: root, now: () => now });
    const legacy = storage.legacyRecordPath(record.jobId);
    await writeFile(legacy, JSON.stringify({ ...record, runNonce: undefined }), { mode: 0o600 });
    vi.mocked(open).mockRejectedValue(fsError("EACCES"));

    const stale = new Date(now - LEASE_STALE_AFTER_MS - 1_000);
    await utimes(dirname(path), stale, stale);
    await utimes(legacy, stale, stale);
    await expect(directory.readLiveLeases()).resolves.toEqual([]);
    expect((await readdir(root)).sort()).toEqual([entry, basename(legacy)].sort());
  });

  it("preserves a holder that renews at the stale cleanup boundary", async () => {
    const { path, root, record } = await liveLease();
    const now = Date.now();
    const directory = new MotionJobLeaseDirectory({ leaseRoot: root, now: () => now });
    const run = { jobId: record.jobId, runNonce: record.runNonce };
    const stale = new Date(now - LEASE_STALE_AFTER_MS - 1_000);
    await utimes(dirname(path), stale, stale);
    const blocked = fsError("EBUSY");
    vi.mocked(open).mockRejectedValueOnce(blocked).mockRejectedValueOnce(blocked).mockRejectedValueOnce(blocked);

    let renewed = false;
    async function renew() {
      await directory.heartbeat(run);
      expect(JSON.parse(await fs.readFile(path, "utf8"))).toMatchObject({ admitted: true, heartbeatAtMs: now });
      renewed = true;
    }
    vi.mocked(rm).mockImplementation(async (target, options) => {
      // The former reaper would already have seen its last stale stat here.
      if (target === dirname(path)) await renew();
      return fs.rm(target, options);
    });

    await expect(directory.readLiveLeases()).resolves.toEqual([]);
    if (!renewed) await renew();
    await expect(directory.claim({ jobId: "job-peer", lane: "ffmpeg", operation: "render.final", limit: 1 }))
      .resolves.toMatchObject({ admitted: false, machineWide: true });
    expect(rm).not.toHaveBeenCalledWith(dirname(path), expect.anything());
  });

  it.each(["lstat", "open", "read"] as const)("keeps an unsettled entry when %s repeatedly fails", async (operation) => {
    const { path, root, storage, record, entry } = await liveLease();
    const reject = vi.fn(async () => { throw fsError("EPERM"); });
    if (operation === "lstat") {
      vi.mocked(lstat).mockImplementation((target, options) => target === path ? reject() : fs.lstat(target, options));
    } else if (operation === "open") {
      vi.mocked(open).mockImplementation(reject);
    } else {
      vi.mocked(open).mockImplementation(async (...args) => {
        const handle = await fs.open(...args);
        vi.spyOn(handle, "read").mockImplementation(reject);
        return handle;
      });
    }

    const result = await readMotionJobLeaseRecordSettling(path, record.callerId);
    const attempts = reject.mock.calls.length;

    const live = await storage.readLive((target) => readMotionJobLeaseRecordSettling(target, record.callerId), () => false);
    expect(live).toEqual([]);
    await expect(readdir(root)).resolves.toEqual([entry]);
    expect(result).toBe(LEASE_RECORD_UNSETTLED);
    expect(attempts).toBe(3);
    expect(reject).toHaveBeenCalledTimes(6);
  });

  it.each(["EPERM", "EACCES", "EBUSY"])("reads the record after one Windows open failure with %s", async (code) => {
    const { path, record } = await liveLease();
    vi.mocked(open).mockRejectedValueOnce(fsError(code));

    await expect(readMotionJobLeaseRecordSettling(path, record.callerId)).resolves.toMatchObject({
      jobId: record.jobId, runNonce: record.runNonce, admitted: true
    });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("waits briefly between Windows sharing-error reads", async () => {
    const { path, record } = await liveLease();
    const events: string[] = [];
    const blockedRead = async () => {
      events.push("read");
      throw fsError("EBUSY");
    };
    vi.mocked(open).mockImplementationOnce(blockedRead).mockImplementationOnce(blockedRead);
    vi.mocked(open).mockImplementation(async (...args) => {
      events.push("read");
      return fs.open(...args);
    });
    vi.mocked(sleep).mockImplementation(async (ms) => {
      events.push("wait");
      expect(ms).toBeGreaterThan(0);
      expect(ms).toBeLessThanOrEqual(10);
    });

    await expect(readMotionJobLeaseRecordSettling(path, record.callerId)).resolves.toEqual(record);
    expect(events).toEqual(["read", "wait", "read", "wait", "read"]);
  });

  it("returns null immediately for a Linux EPERM", async () => {
    host.platform = "linux";
    const { path, record } = await liveLease();
    vi.mocked(open).mockRejectedValueOnce(fsError("EPERM"));

    await expect(readMotionJobLeaseRecordSettling(path, record.callerId)).resolves.toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("keeps a lease through three identity mismatches in production enumeration", async () => {
    host.platform = "linux";
    const { path, root, record } = await liveLease();
    const directory = new MotionJobLeaseDirectory({ leaseRoot: root, now: () => record.heartbeatAtMs });
    let mismatches = 0;
    vi.mocked(lstat).mockImplementation(async (target, options) => {
      const facts = await fs.lstat(target, options);
      if (target === path && mismatches < 3) {
        mismatches++;
        return Object.assign(facts, { ino: BigInt(facts.ino) + 1n });
      }
      return facts;
    });

    await expect(directory.readLiveLeases()).resolves.toEqual([]);
    expect(mismatches).toBe(3);
    await expect(directory.readLiveLeases()).resolves.toEqual([record]);
  });
});

describe("verifying admission", () => {
  it.each([
    { fault: "open error", retainPending: true },
    { fault: "open error", retainPending: false },
    { fault: "identity mismatch", retainPending: true },
    { fault: "sharing contention", retainPending: false },
  ])("preserves admission on repeat claim with $fault and retainPending=$retainPending", async ({ fault, retainPending }) => {
    host.platform = fault === "sharing contention" ? "win32" : "linux";
    const leaseRoot = join(await scratch(), "leases");
    const directory = new MotionJobLeaseDirectory({ leaseRoot });
    const input = { jobId: "job-holder", lane: "ffmpeg", operation: "render.final", limit: 1, retainPending };
    const first = await directory.claim(input);
    expect(first).toMatchObject({ admitted: true, machineWide: true });
    const run = first.run!;
    const path = new MotionJobLeaseRunStorage(leaseRoot, process.pid).recordPath(run);
    const before = await fs.readFile(path, "utf8");
    // The initial read succeeds. The scan then fails only while reading the holder.
    vi.mocked(open).mockImplementationOnce(fs.open);
    for (let attempt = 0; attempt < (fault === "open error" ? 1 : 3); attempt++) {
      if (fault !== "identity mismatch") {
        vi.mocked(open).mockRejectedValueOnce(fsError(fault === "open error" ? "EACCES" : "EBUSY"));
        continue;
      }
      vi.mocked(open).mockImplementationOnce(async (...args) => {
        const handle = await fs.open(...args);
        const facts = await handle.stat({ bigint: true });
        vi.spyOn(handle, "stat").mockResolvedValue(Object.assign(facts, { ino: facts.ino + 1n }));
        return handle;
      });
    }

    await expect(directory.claim({ ...input, run })).resolves.toMatchObject({ admitted: false, machineWide: true });
    await expect.soft(fs.readFile(path, "utf8")).resolves.toBe(before);
    const peer = new MotionJobLeaseDirectory({ leaseRoot });
    await expect(peer.claim({ ...input, jobId: "job-peer" })).resolves.toMatchObject({ admitted: false, machineWide: true });
  });

  it.each([
    { retainPending: true, blockedReads: 3, keepPending: true },
    { retainPending: false, blockedReads: 3, keepPending: false },
    { retainPending: true, blockedReads: 6, keepPending: true }
  ])("clears an unverified promotion with retainPending=$retainPending and $blockedReads busy reads", async ({
    retainPending, blockedReads, keepPending
  }) => {
    const root = join(await scratch(), "leases");
    const directory = new MotionJobLeaseDirectory({ leaseRoot: root });
    const input = { jobId: "job-waiting", operation: "render.final", lane: "ffmpeg" };
    const run = await directory.announce(input);
    expect(run).not.toBeNull();
    vi.mocked(rename).mockImplementationOnce(async (source, target) => {
      await fs.rename(source, target);
      for (let attempt = 0; attempt < blockedReads; attempt += 1) {
        vi.mocked(open).mockRejectedValueOnce(fsError("EBUSY"));
      }
    });
    await expect(directory.claim({ ...input, run: run!, limit: 1, retainPending })).resolves.toMatchObject({
      admitted: false, machineWide: true, rank: null, run
    });
    expect(directory.isDegraded).toBe(false);
    if (keepPending) {
      const path = new MotionJobLeaseRunStorage(root, process.pid).recordPath(run!);
      const pending = JSON.parse(await fs.readFile(path, "utf8"));
      expect(pending).toMatchObject({ ...run, admitted: false });
      expect(pending).not.toHaveProperty("admittedAtMs");
    } else {
      await expect(readdir(root)).resolves.toEqual([]);
    }
  });
});

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-lease-sharing-"));
  roots.push(root);
  return root;
}

async function leaseFile(): Promise<string> {
  const path = join(await scratch(), "lease.json");
  await writeFile(path, "{}");
  return path;
}

async function liveLease() {
  const root = join(await scratch(), "leases");
  const storage = new MotionJobLeaseRunStorage(root, process.pid);
  const run = { jobId: "job-sharing", runNonce: "12345678-abcd" };
  const record = {
    ...run,
    schema: "shellx-motion/job-lease@1",
    callerId: "caller-a",
    pid: process.pid,
    operation: "render.final",
    lane: "ffmpeg",
    startedAtMs: 1_000,
    admittedAtMs: 1_000,
    heartbeatAtMs: 1_001,
    admitted: true
  };
  await storage.publish(run, record);
  vi.mocked(rename).mockClear();
  const path = storage.recordPath(run);
  return { root, storage, path, record, entry: basename(dirname(path)) };
}

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

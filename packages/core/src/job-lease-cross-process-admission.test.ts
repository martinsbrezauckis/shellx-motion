/**
 * The machine-wide cap must hold when admission decisions interleave.
 *
 * The defect these guard: a claim took a snapshot of the lease
 * directory, ranked itself, and only then wrote its promotion. Two processes whose snapshots were
 * taken before either promotion was visible could both conclude "rank 0 of a limit of 1" and both
 * promote, while each receipt said `machineWide: true`. The per-process cap stayed intact; the
 * cross-process one did not.
 *
 * Three layers, because a race is easy to describe and hard to hit by luck:
 *  1. Forced interleavings between two independent lease instances over one lease root. These
 *     place the second process's whole claim inside the first process's snapshot-to-promotion
 *     window, so they fail deterministically on the unfixed code.
 *  2. A same-process interleaving between a heartbeat and a promotion, which erased the promotion.
 *  3. Real operating-system processes started on the same wall-clock instant, many rounds.
 */
import { execFile, type ExecFileOptionsWithStringEncoding } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";

import { LEASE_STALE_AFTER_MS, MotionJobLeaseDirectory } from "./job-lease";
import type { MotionJobLeaseRun } from "./job-lease-run-storage";

/** Lets one test pause the next lease-record read, to hold a read-modify-write open on purpose. */
const recordReads = vi.hoisted(() => ({ afterNextRead: undefined as undefined | (() => Promise<void>) }));
vi.mock("./job-lease-run-storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./job-lease-run-storage")>();
  return {
    ...actual,
    readMotionJobLeaseRecord: async (...args: Parameters<typeof actual.readMotionJobLeaseRecord>) => {
      const record = await actual.readMotionJobLeaseRecord(...args);
      const hook = recordReads.afterNextRead;
      recordReads.afterNextRead = undefined;
      if (hook) await hook();
      return record;
    }
  };
});

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];
afterEach(async () => {
  recordReads.afterNextRead = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratchDirectory(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A lease directory standing in for one independent Motion process. */
function processView(root: string, pid: number, clock: { now: number }, alive: Set<number>): MotionJobLeaseDirectory {
  return new MotionJobLeaseDirectory({ leaseRoot: root, pid, now: () => clock.now, isProcessAlive: (candidate) => alive.has(candidate) });
}

const REQUEST = { lane: "ffmpeg", operation: "render.final" } as const;

/**
 * Wrap a view's `readLiveLeases`, which is the admission snapshot. `behaviour(callNumber)` runs
 * after the real snapshot was taken, so a pause there is exactly "snapshot taken, decision not yet
 * acted on" — the window the finding describes. Call 1 is the ranking snapshot and call 2 is the
 * post-promotion verification.
 */
function observeSnapshots(view: MotionJobLeaseDirectory, behaviour: (callNumber: number) => Promise<void>): void {
  const original = view.readLiveLeases.bind(view);
  let calls = 0;
  vi.spyOn(view, "readLiveLeases").mockImplementation(async () => {
    calls += 1;
    const callNumber = calls;
    const snapshot = await original();
    await behaviour(callNumber);
    return snapshot;
  });
}

async function holders(view: MotionJobLeaseDirectory): Promise<string[]> {
  return (await view.readLiveLeases()).filter((entry) => entry.admitted).map((entry) => entry.jobId).sort();
}

describe("two processes whose admission decisions interleave", () => {
  async function lateAndEarly() {
    const root = join(await scratchDirectory("shellx-motion-lease-race-"), "leases");
    // Both ask in the same millisecond, so request order falls to the jobId tie-break and
    // "a-early" ranks ahead of "z-late" whenever both are visible to the same snapshot.
    const clock = { now: 1_000 };
    const alive = new Set([1301, 1302]);
    return {
      late: processView(root, 1301, clock, alive),
      early: processView(root, 1302, clock, alive),
      clock,
      alive,
      root
    };
  }

  it("admits only one when the second process runs its whole claim inside the first one's snapshot-to-promotion window", async () => {
    const { late, early } = await lateAndEarly();
    const lateRun = await late.announce({ jobId: "z-late", ...REQUEST });
    expect(lateRun).not.toBeNull();
    const snapshotTaken = deferred();
    const resume = deferred();
    // The late process has read the directory — which contains only itself, because "a-early" has
    // not published yet — and is about to promote on that basis.
    observeSnapshots(late, async (call) => {
      if (call !== 1) return;
      snapshotTaken.resolve();
      await resume.promise;
    });
    const lateClaim = late.claim({ jobId: "z-late", ...REQUEST, limit: 1, run: lateRun! });
    await snapshotTaken.promise;

    // The early process now announces, ranks itself first, and promotes — all before the late one acts.
    const earlyClaim = await early.claim({ jobId: "a-early", ...REQUEST, limit: 1 });
    expect(earlyClaim).toMatchObject({ admitted: true, machineWide: true });
    resume.resolve();
    const lateResult = await lateClaim;

    // Admitting here would be a receipt that says `machineWide: true` over two running renders.
    expect(lateResult).toMatchObject({ admitted: false, machineWide: true });
    expect(await holders(early)).toEqual(["a-early"]);
  });

  it("keeps a yielding claim visible as pending when the caller asked to retain it", async () => {
    const { late, early } = await lateAndEarly();
    const lateRun = await late.announce({ jobId: "z-late", ...REQUEST });
    const snapshotTaken = deferred();
    const resume = deferred();
    observeSnapshots(late, async (call) => {
      if (call !== 1) return;
      snapshotTaken.resolve();
      await resume.promise;
    });
    const lateClaim = late.claim({ jobId: "z-late", ...REQUEST, limit: 1, run: lateRun!, retainPending: true });
    await snapshotTaken.promise;
    await early.claim({ jobId: "a-early", ...REQUEST, limit: 1 });
    resume.resolve();

    expect(await lateClaim).toMatchObject({ admitted: false, run: lateRun });
    const live = await early.readLiveLeases();
    // Still in the queue, with its original request time, but holding nothing.
    expect(live.find((entry) => entry.jobId === "z-late")).toMatchObject({ admitted: false, startedAtMs: 1_000 });
    expect(live.find((entry) => entry.jobId === "z-late")?.admittedAtMs).toBeUndefined();
    expect(await holders(early)).toEqual(["a-early"]);
  });

  it("never admits both when each has promoted before either has verified, and one of them wins on retry", async () => {
    const { late, early } = await lateAndEarly();
    const lateRun = await late.announce({ jobId: "z-late", ...REQUEST });
    const earlyRun = await early.announce({ jobId: "a-early", ...REQUEST });
    expect(lateRun && earlyRun).toBeTruthy();
    const lateStale = deferred();
    const lateStaleReached = deferred();
    const bothPromoted = deferred();
    const earlyRanked = deferred();
    const earlyPromoted = deferred();
    const latePromoted = deferred();
    // The late process ranks itself on a snapshot taken before "a-early" published. Both then promote,
    // and each pauses at its verification snapshot until the other has also promoted.
    // Unlike the previous case, nothing here lets either side see the other before it promotes.
    let lateCalls = 0;
    const lateOriginal = late.readLiveLeases.bind(late);
    vi.spyOn(late, "readLiveLeases").mockImplementation(async () => {
      lateCalls += 1;
      const call = lateCalls;
      if (call === 1) {
        // Rank on a snapshot that only contains this process: hide the other lease for this read only.
        const snapshot = (await lateOriginal()).filter((entry) => entry.jobId === "z-late");
        lateStaleReached.resolve();
        await lateStale.promise;
        return snapshot;
      }
      if (call === 2) {
        latePromoted.resolve();
        await bothPromoted.promise;
      }
      return await lateOriginal();
    });
    let earlyCalls = 0;
    const earlyOriginal = early.readLiveLeases.bind(early);
    vi.spyOn(early, "readLiveLeases").mockImplementation(async () => {
      earlyCalls += 1;
      const call = earlyCalls;
      if (call === 2) {
        earlyPromoted.resolve();
        await bothPromoted.promise;
      }
      const snapshot = await earlyOriginal();
      if (call === 1) earlyRanked.resolve();
      return snapshot;
    });

    const lateClaim = late.claim({ jobId: "z-late", ...REQUEST, limit: 1, run: lateRun!, retainPending: true });
    await lateStaleReached.promise;
    const earlyClaim = early.claim({ jobId: "a-early", ...REQUEST, limit: 1, run: earlyRun!, retainPending: true });
    // The early process must have ranked itself (seeing the late one still pending) before the late one promotes.
    await earlyRanked.promise;
    lateStale.resolve();
    // Without a verification step the claims simply return; do not wait for a pause that cannot come.
    await Promise.race([Promise.all([earlyPromoted.promise, latePromoted.promise]), Promise.all([lateClaim, earlyClaim])]);
    // Both records now say admitted. Neither verification has run yet.
    expect(await holders(early)).toEqual(["a-early", "z-late"]);
    bothPromoted.resolve();
    const [lateResult, earlyResult] = await Promise.all([lateClaim, earlyClaim]);

    expect([lateResult.admitted, earlyResult.admitted].filter(Boolean).length).toBeLessThanOrEqual(1);
    expect((await holders(early)).length).toBeLessThanOrEqual(1);

    // Both yielded, which is safe but not live; a retry (the governor's jittered loop) settles it.
    const retry = await early.claim({ jobId: "a-early", ...REQUEST, limit: 1, run: earlyRun!, retainPending: true });
    const lateRetry = await late.claim({ jobId: "z-late", ...REQUEST, limit: 1, run: lateRun!, retainPending: true });
    expect(retry.admitted).toBe(true);
    expect(lateRetry.admitted).toBe(false);
    expect(await holders(early)).toEqual(["a-early"]);
  });

  it("holds a limit of two against three racing claimants", async () => {
    const root = join(await scratchDirectory("shellx-motion-lease-race-"), "leases");
    const clock = { now: 1_000 };
    const alive = new Set([1401, 1402, 1403]);
    const views = [1401, 1402, 1403].map((pid) => processView(root, pid, clock, alive));
    const names = ["job-a", "job-b", "job-c"];
    // Create the directory before the race so this case measures ordering alone; the first-use
    // creation race is covered separately below and in private-runtime-directory.test.ts.
    await views[0].release((await views[0].announce({ jobId: "seed", ...REQUEST }))!);
    const runs = await Promise.all(views.map((view, index) => view.announce({ jobId: names[index], ...REQUEST })));
    // Every claimant is ranked against a snapshot that cannot yet show anyone's promotion.
    const results = await Promise.all(views.map((view, index) => view.claim({
      jobId: names[index], ...REQUEST, limit: 2, run: runs[index]!, retainPending: true
    })));

    expect(results.every((result) => result.machineWide)).toBe(true);
    expect(results.filter((result) => result.admitted).length).toBeLessThanOrEqual(2);
    expect((await holders(views[0])).length).toBeLessThanOrEqual(2);
  });

  it("does not let a claimant that died between promoting and verifying keep the slot", async () => {
    const { late, early, alive } = await lateAndEarly();
    const lateRun = await late.announce({ jobId: "z-late", ...REQUEST });
    const promoted = deferred();
    const never = deferred();
    // The late process promotes, then is killed before its verification snapshot returns.
    observeSnapshots(late, async (call) => {
      if (call !== 2) return;
      promoted.resolve();
      await never.promise;
    });
    const orphan = late.claim({ jobId: "z-late", ...REQUEST, limit: 1, run: lateRun! });
    // Settling here would mean the claim never reached a verification step at all.
    await Promise.race([promoted.promise, orphan]);
    expect(await holders(early)).toEqual(["z-late"]);
    alive.delete(1301);

    // The next snapshot reaps the dead promoter's lease by the ordinary liveness rule: no lock
    // was taken, so there is nothing to recover and nothing that can stay held.
    expect(await early.claim({ jobId: "a-early", ...REQUEST, limit: 1 })).toMatchObject({ admitted: true, machineWide: true });
    expect(await holders(early)).toEqual(["a-early"]);
    never.resolve();
    await orphan.catch(() => {});
  });

  it("reclaims a promoted claimant that stopped heartbeating before it verified", async () => {
    const { late, early, clock } = await lateAndEarly();
    const lateRun = await late.announce({ jobId: "z-late", ...REQUEST });
    const promoted = deferred();
    const never = deferred();
    observeSnapshots(late, async (call) => {
      if (call !== 2) return;
      promoted.resolve();
      await never.promise;
    });
    const wedged = late.claim({ jobId: "z-late", ...REQUEST, limit: 1, run: lateRun! });
    await Promise.race([promoted.promise, wedged]);

    // The pid is alive, but the wedged process never heartbeats again.
    clock.now += LEASE_STALE_AFTER_MS + 1;
    expect(await early.claim({ jobId: "a-early", ...REQUEST, limit: 1 })).toMatchObject({ admitted: true, machineWide: true });
    never.resolve();
    await wedged.catch(() => {});
  });

  // Another same-user process can place any entry in the lease root. A FIFO with no writer used to
  // block the verification read forever while the heartbeat kept the promoted slot admitted.
  it.skipIf(process.platform === "win32")("settles a claim when a FIFO is planted between promotion and verification", async () => {
    const { early, root } = await lateAndEarly();
    observeSnapshots(early, async (call) => {
      if (call !== 1) return;
      await mkdir(join(root, "planted.lease"));
      await execFileAsync("mkfifo", [join(root, "planted.lease", "lease.json")]);
    });

    const claim = early.claim({ jobId: "a-early", ...REQUEST, limit: 1 });
    const settled = await Promise.race([claim, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 5_000))]);

    expect(settled).toMatchObject({ admitted: true, machineWide: true });
    await expect(readdir(root)).resolves.not.toContain("planted.lease");
  });

  // O_NOFOLLOW guards only the final `lease.json`. A `.lease` entry that is a link to a
  // genuine holder's directory returned that holder a second time, so at a limit of two one holder
  // filled both slots (observed 3, rank 2) and a free slot was refused. A junction needs no privilege
  // on Windows and is an ordinary symbolic link elsewhere.
  it("counts a holder once when a linked lease directory points at it", async () => {
    const { late, early, root } = await lateAndEarly();
    expect(await late.claim({ jobId: "z-late", ...REQUEST, limit: 2 })).toMatchObject({ admitted: true, machineWide: true });
    const [holderEntry] = (await readdir(root)).filter((entry) => entry.endsWith(".lease"));
    await symlink(join(root, holderEntry!), join(root, "duplicate.lease"), "junction");

    expect(await early.claim({ jobId: "a-early", ...REQUEST, limit: 2 })).toMatchObject({
      admitted: true, machineWide: true, observed: 2, rank: 1
    });
    // Only the planted link is removed; the holder it pointed at keeps its slot.
    const entries = await readdir(root);
    expect(entries).not.toContain("duplicate.lease");
    expect(entries).toContain(holderEntry);
    expect(await holders(early)).toEqual(["a-early", "z-late"]);
  });

  it("reports machineWide false rather than admitting on a verification it could not perform", async () => {
    const { late } = await lateAndEarly();
    const original = late.readLiveLeases.bind(late);
    let calls = 0;
    vi.spyOn(late, "readLiveLeases").mockImplementation(async () => {
      calls += 1;
      // The ranking snapshot works; the verification snapshot fails.
      if (calls === 2) throw new Error("verification snapshot unreadable");
      return await original();
    });
    const result = await late.claim({ jobId: "z-late", ...REQUEST, limit: 1 });

    expect(result.admitted).toBe(true);
    expect(result.machineWide).toBe(false);
    expect(late.isDegraded).toBe(true);
  });
});

describe("a heartbeat and a promotion of the same run in one process", () => {
  it("does not erase the promotion when the heartbeat read before it and writes after it", async () => {
    const root = join(await scratchDirectory("shellx-motion-lease-race-"), "leases");
    const clock = { now: 1_000 };
    const leases = processView(root, 1501, clock, new Set([1501]));
    const run: MotionJobLeaseRun | null = await leases.announce({ jobId: "job-hb", ...REQUEST });
    expect(run).not.toBeNull();
    const heartbeatRead = deferred();
    const resumeHeartbeat = deferred();
    recordReads.afterNextRead = async () => {
      heartbeatRead.resolve();
      await resumeHeartbeat.promise;
    };

    clock.now += 5_000;
    const heartbeat = leases.heartbeat(run!);
    await heartbeatRead.promise;
    // The heartbeat holds a copy that says "pending". The promotion lands while it is held.
    const claim = leases.claim({ jobId: "job-hb", ...REQUEST, limit: 1, run: run! });
    await Promise.race([claim, new Promise((resolve) => setTimeout(resolve, 150))]);
    resumeHeartbeat.resolve();
    await Promise.all([heartbeat, claim]);

    // A holder that reverted to "pending" would let a second process take the same slot.
    expect((await claim).admitted).toBe(true);
    expect(await holders(leases)).toEqual(["job-hb"]);
    expect((await leases.readLiveLeases())[0]?.heartbeatAtMs).toBe(6_000);
  });
});

/**
 * Real-process rounds and their budget. On Windows every lease operation re-checks the route's ACLs;
 * a 6-round contended run took about 100 s there under load (correct, every round served), so 24
 * rounds could not fit any sensible budget. Four rounds still race every contender on each start.
 */
const REAL_PROCESS_ROUNDS = process.platform === "win32" ? 4 : 24;
const REAL_PROCESS_TIMEOUT_MS = process.platform === "win32" ? 300_000 : 120_000;

const TSX_CLI = createRequire(import.meta.url).resolve("tsx/cli");
const RACE_FIXTURE = fileURLToPath(new URL("./job-lease-race.fixture.ts", import.meta.url));

function runTsx(args: string[], options: Omit<ExecFileOptionsWithStringEncoding, "encoding"> = {}) {
  const ipcTmpdir = process.env.SHELLX_MOTION_TEST_IPC_TMPDIR;
  const env = { ...process.env, ...options.env };
  if (ipcTmpdir) {
    // Vitest fixtures use a checkout-local TMPDIR; tsx opens a Unix-domain compiler socket below
    // tmpdir(), whose pathname limit is much shorter than a nested worktree. Only the socket route
    // is redirected: every lease and marker path stays an explicit argument.
    env.TMPDIR = ipcTmpdir;
    env.TEMP = ipcTmpdir;
    env.TMP = ipcTmpdir;
  }
  return execFileAsync(process.execPath, [TSX_CLI, ...args], { ...options, env, encoding: "utf8" });
}

describe("independent operating-system processes racing for the same slots", () => {
  it.each([
    { processes: 3, limit: 1, rounds: REAL_PROCESS_ROUNDS },
    { processes: 4, limit: 2, rounds: REAL_PROCESS_ROUNDS }
  ])("never holds more than $limit slot(s) with $processes processes over $rounds rounds", async ({ processes, limit, rounds }) => {
    const root = await scratchDirectory("shellx-motion-lease-procs-");
    const leaseRoot = join(root, "leases");
    const markerRoot = join(root, "markers");
    const violationLog = join(root, "violations.log");
    await writeFile(violationLog, "");
    // A warm machine already has its per-user lease directory. Creating it is a separate one-time
    // event, covered by the fresh-root case below, so this case measures admission ordering alone.
    const seed = new MotionJobLeaseDirectory({ leaseRoot });
    const seedRun = await seed.announce({ jobId: "seed", ...REQUEST });
    expect(seedRun).not.toBeNull();
    await seed.release(seedRun!);
    const periodMs = 160;
    // Process start-up is slow and uneven, so the first round starts well after every child is up.
    const startAtMs = Date.now() + 5_000;
    const children = Array.from({ length: processes }, (_, index) => runTsx([
      RACE_FIXTURE, leaseRoot, markerRoot, violationLog, `p${index}`, String(limit), String(startAtMs), String(rounds), String(periodMs), "12"
    ]));

    const summaries = (await Promise.all(children)).map((child) => JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "{}") as {
      admittedRounds: number; uncoordinated: number;
    });

    const violations = (await readFile(violationLog, "utf8")).split("\n").filter(Boolean);
    expect(violations).toEqual([]);
    // Every contender was eventually served every round, so the proof above was not vacuous.
    expect(summaries.map((summary) => summary.admittedRounds)).toEqual(Array(processes).fill(rounds));
    expect(summaries.every((summary) => summary.uncoordinated === 0)).toBe(true);
  }, REAL_PROCESS_TIMEOUT_MS);

  // Every contender finds the lease root missing and creates it at the same instant. The losers of
  // that mkdir used to cache the refusal and count process-locally (`machineWide: false`) for the
  // rest of their lives; they must adopt the root the winner made, which is just as private.
  it("keeps every process machine-wide when they all create a fresh lease root at once", async () => {
    const root = await scratchDirectory("shellx-motion-lease-fresh-");
    const leaseRoot = join(root, "leases");
    const markerRoot = join(root, "markers");
    const violationLog = join(root, "violations.log");
    await writeFile(violationLog, "");
    const processes = 6;
    const rounds = 2;
    const startAtMs = Date.now() + 5_000;
    const children = Array.from({ length: processes }, (_, index) => runTsx([
      RACE_FIXTURE, leaseRoot, markerRoot, violationLog, `f${index}`, "2", String(startAtMs), String(rounds), "160", "12"
    ]));

    const summaries = (await Promise.all(children)).map((child) => JSON.parse(child.stdout.trim().split("\n").at(-1) ?? "{}") as {
      admittedRounds: number; uncoordinated: number;
    });

    expect((await readFile(violationLog, "utf8")).split("\n").filter(Boolean)).toEqual([]);
    expect(summaries.map((summary) => summary.uncoordinated)).toEqual(Array(processes).fill(0));
    expect(summaries.map((summary) => summary.admittedRounds)).toEqual(Array(processes).fill(rounds));
  }, REAL_PROCESS_TIMEOUT_MS);
});

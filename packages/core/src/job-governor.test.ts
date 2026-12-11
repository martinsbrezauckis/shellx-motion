import { lstat, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MotionJobLeaseDirectory } from "./job-lease";
import { MotionHostJob, runInMotionHostJob } from "./host-job";
import { createTrustedWorkspaceAnchor, withTrustedWorkspaceAnchor } from "./output-path-trusted-workspace";
import {
  assertLocalMotionFrameBudget,
  assertLocalMotionFrameCountBudget,
  LocalMotionJobError,
  LocalMotionJobGovernor,
  prepareLocalMotionScratchRoot,
} from "./job-governor";

import { POLICY, UNHURRIED, useGovernorFixture } from "./job-governor.test-support";

describe("local Motion job governor", () => {
  const fixture = useGovernorFixture();

  it("rejects oversized frame allocations and hostile frame counts before execution", () => {
    expect(() => assertLocalMotionFrameBudget({ width: 7_680, height: 4_320 })).not.toThrow();
    expect(() => assertLocalMotionFrameBudget({ width: 7_680, height: 4_320, deviceScaleFactor: 2 }))
      .toThrow(expect.objectContaining({ code: "job_input_budget_exceeded" }));
    expect(() => assertLocalMotionFrameBudget({ width: 100_000, height: 100_000 }))
      .toThrow(expect.objectContaining({ code: "job_input_budget_exceeded" }));
    expect(() => assertLocalMotionFrameCountBudget(216_000)).not.toThrow();
    expect(() => assertLocalMotionFrameCountBudget(Number.MAX_SAFE_INTEGER))
      .toThrow(expect.objectContaining({ code: "job_input_budget_exceeded" }));
  });

  it("serializes jobs through one shared admission limit and records queue evidence", async () => {
    let releaseFirst!: () => void;
    let reportFirstStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstStarted = new Promise<void>((resolve) => { reportFirstStarted = resolve; });
    const started: string[] = [];
    const governor = new LocalMotionJobGovernor(UNHURRIED, { freeScratchBytes: async () => 1_000 });
    const first = governor.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async () => {
      started.push("first");
      reportFirstStarted();
      await firstGate;
      return 1;
    });
    await firstStarted;
    const second = governor.run({ lane: "browser", operation: "preview.frames", scratchRoot: fixture.scratchRoot }, async () => {
      started.push("second");
      return 2;
    });
    try {
      // The second job announces its lease before it joins the queue, which is slow on Windows.
      await expect.poll(() => governor.snapshot(), { timeout: 30_000 }).toMatchObject({ activeJobs: 1, queuedJobs: 1 });
      expect(started).toEqual(["first"]);
    } finally {
      releaseFirst();
    }
    expect((await first).value).toBe(1);
    const secondResult = await second;
    expect(secondResult.value).toBe(2);
    expect(secondResult.evidence.queueWaitMs).toBeGreaterThanOrEqual(0);
    expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0 });
  });

  it("fails before execution when free scratch cannot cover the floor and reservation", async () => {
    const governor = new LocalMotionJobGovernor(POLICY, { freeScratchBytes: async () => 149 });
    let ran = false;
    await expect(governor.run({ lane: "batch", operation: "render.batch", scratchRoot: fixture.scratchRoot }, async () => {
      ran = true;
    })).rejects.toMatchObject({
      code: "job_scratch_budget_failed",
      evidence: { state: "scratch_budget_failed", scratch: { freeBytesAtStart: 149, reservedBytes: 50, minFreeBytes: 100 } },
    });
    expect(ran).toBe(false);
    expect(governor.snapshot().activeJobs).toBe(0);
  });

  // This host-running fixture uses the POSIX-only trusted workspace anchor.
  it.skipIf(process.platform === "win32")("releases the acquired in-process slot when the host running transition rejects", async () => {
    const governor = new LocalMotionJobGovernor(POLICY, { freeScratchBytes: async () => 1_000, leases: null });
    const root = fixture.root;
    await withTrustedWorkspaceAnchor(await createTrustedWorkspaceAnchor(root), async () => {
      const host = await MotionHostJob.begin({
        jobId: "cut:governor-running-reject", callerId: "cut:workspace", lane: "ffmpeg", operation: "render.final",
        leases: new MotionJobLeaseDirectory({ leaseRoot: join(root, "leases") }), records: null,
        onRunning: async () => { throw new Error("coordinator running evidence unavailable"); }
      });
      let ran = false;
      try {
        await expect(runInMotionHostJob(host, async () => await governor.run({
          lane: "ffmpeg", operation: "render.final", scratchRoot: join(fixture.root, "scratch-host-running-reject")
        }, async () => { ran = true; }))).rejects.toThrow("coordinator running evidence unavailable");
        expect(ran).toBe(false);
        expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0 });
        await expect(governor.run({
          lane: "ffmpeg", operation: "render.after-host-running-reject", scratchRoot: join(fixture.root, "scratch-host-running-reject")
        }, async () => "next")).resolves.toMatchObject({ value: "next" });
      } finally {
        await host.releaseCapacityWithoutRecord();
      }
    });
  });

  it("creates canonical scratch directories without traversing symlink or junction components", async () => {
    const root = await mkdtemp(join(tmpdir(), "shellx-motion-scratch-guard-"));
    const outside = await mkdtemp(join(tmpdir(), "shellx-motion-scratch-outside-"));
    try {
      const safeRoot = join(root, "safe", "nested");
      const prepared = await prepareLocalMotionScratchRoot(safeRoot);
      expect(prepared).toBe(await realpath(safeRoot));
      expect((await lstat(prepared)).isDirectory()).toBe(true);

      const link = join(root, "redirect");
      await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
      await expect(prepareLocalMotionScratchRoot(join(link, "escaped"))).rejects.toMatchObject({
        code: "job_scratch_path_unsafe",
        message: "Motion job scratch root must be a canonical directory without symlink or reparse-point components."
      });
      await expect(lstat(join(outside, "escaped"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]);
    }
  });

  it("records unsafe scratch admission as a typed non-execution result", async () => {
    const governor = new LocalMotionJobGovernor(POLICY, {
      prepareScratchRoot: async () => {
        throw new LocalMotionJobError("job_scratch_path_unsafe", "unsafe scratch");
      },
      freeScratchBytes: async () => 1_000,
    });
    let ran = false;
    await expect(governor.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: join(fixture.root, "scratch-unsafe") }, async () => {
      ran = true;
    })).rejects.toMatchObject({
      code: "job_scratch_path_unsafe",
      evidence: {
        state: "scratch_path_unsafe",
        scratch: { pathSafety: "canonical-no-symlink", freeBytesAtStart: 0 }
      }
    });
    expect(ran).toBe(false);
  });

  it("does not overbook one filesystem through different scratch directory names", async () => {
    let releaseFirst!: () => void;
    let reportFirstStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstStarted = new Promise<void>((resolve) => { reportFirstStarted = resolve; });
    const governor = new LocalMotionJobGovernor({ ...UNHURRIED, maxConcurrentJobs: 2 }, { freeScratchBytes: async () => 180 });
    const first = governor.run({ lane: "ffmpeg", operation: "render.first", scratchRoot: join(fixture.root, "scratch-one") }, async () => {
      reportFirstStarted();
      return firstGate;
    });
    await firstStarted;
    try {
      await expect(governor.run({ lane: "browser", operation: "render.second", scratchRoot: join(fixture.root, "scratch-two") }, async () => undefined))
        .rejects.toMatchObject({ code: "job_scratch_budget_failed", evidence: { state: "scratch_budget_failed" } });
    } finally {
      releaseFirst();
    }
    await first;
  });

  it("aborts a cooperative job after its wall-clock budget", async () => {
    const governor = new LocalMotionJobGovernor(POLICY, { freeScratchBytes: async () => 1_000 });
    await expect(governor.run({
      lane: "browser", operation: "preview.frames", scratchRoot: fixture.scratchRoot, policy: { maxWallClockMs: 100 },
    }, async ({ signal }) => {
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    })).rejects.toMatchObject({ code: "job_deadline_exceeded", evidence: { state: "deadline_exceeded" } });
    expect(governor.snapshot().activeJobs).toBe(0);
  });

  it.each([
    ["caller cancellation", true, { name: "AbortError" }],
    ["wall-clock deadline", false, { code: "job_deadline_exceeded", evidence: { state: "deadline_exceeded" } }]
  ] as Array<[string, boolean, Record<string, unknown>]>)
  ("releases the terminal slot after %s so a later governed operation can run", async (_label, callerCancels, expectedFailure) => {
    const controller = new AbortController();
    const governor = new LocalMotionJobGovernor({ ...POLICY, maxWallClockMs: 100 }, {
      freeScratchBytes: async () => 1_000,
      leases: null
    });
    let entered!: () => void;
    const enteredOperation = new Promise<void>((resolve) => { entered = resolve; });
    const terminal = governor.run({
      lane: "ffmpeg",
      operation: "render.terminal-cleanup",
      scratchRoot: join(fixture.root, "scratch-terminal-cleanup"),
      ...(callerCancels ? { signal: controller.signal } : {})
    }, async ({ signal }) => {
      entered();
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    });
    await enteredOperation;
    if (callerCancels) controller.abort();
    await expect(terminal).rejects.toMatchObject(expectedFailure);
    expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0 });
    await expect(governor.run({
      lane: "quality",
      operation: "quality.after-terminal-cleanup",
      scratchRoot: join(fixture.root, "scratch-terminal-cleanup")
    }, async () => _label)).resolves.toMatchObject({ value: _label });
    expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0 });
  });

  it("removes a cancelled queued job without consuming the next slot", async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const governor = new LocalMotionJobGovernor(UNHURRIED, { freeScratchBytes: async () => 1_000 });
    const first = governor.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async () => firstGate);
    const controller = new AbortController();
    const queued = governor.run({ lane: "quality", operation: "quality.check", scratchRoot: fixture.scratchRoot, signal: controller.signal }, async () => undefined);
    controller.abort();
    try {
      await expect(queued).rejects.toBeInstanceOf(LocalMotionJobError);
    } finally {
      releaseFirst();
    }
    await first;
    expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0 });
  });

  it("does not start expensive work when cancellation arrives during scratch admission", async () => {
    let finishScratch!: (bytes: number) => void;
    const scratch = new Promise<number>((resolve) => { finishScratch = resolve; });
    let enteredScratch!: () => void;
    const inScratchAdmission = new Promise<void>((resolve) => { enteredScratch = resolve; });
    const governor = new LocalMotionJobGovernor(POLICY, {
      freeScratchBytes: async () => { enteredScratch(); return scratch; },
    });
    const controller = new AbortController();
    let ran = false;
    const job = governor.run({
      lane: "native",
      operation: "native.preview.frame",
      scratchRoot: fixture.scratchRoot,
      signal: controller.signal,
    }, async () => { ran = true; });
    // Wait for admission before cancelling, so this exercises the path it names. Aborting straight
    // after run() now lands in the pre-admission check instead, which is a different code path with
    // a different (typed) error — covered by "removes a cancelled queued job" above.
    await inScratchAdmission;
    controller.abort();
    finishScratch(1_000);

    await expect(job).rejects.toMatchObject({ name: "AbortError" });
    expect(ran).toBe(false);
    expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0 });
  });
  it("holds one concurrency cap across separate governor instances sharing a lease directory", async () => {
    // Two governors stand in for two Motion processes — a Cut agent and a CLI invocation. Before
    // machine-wide leases each counted only its own activeJobs, so a maxConcurrentJobs of 1
    // admitted both and the memory ceiling doubled.
    const leaseRoot = join(fixture.root, "lease-leases");
    const alive = new Set([9001, 9002]);
    const clock = { now: 1_000 };
    const leasesFor = (pid: number) => new MotionJobLeaseDirectory({
      leaseRoot, pid, now: () => clock.now, isProcessAlive: (candidate) => alive.has(candidate)
    });
    const services = (pid: number) => ({ freeScratchBytes: async () => 1_000, leases: leasesFor(pid) });
    // The second process waits for the first one's release, which takes longer than POLICY's one
    // second queue budget on a slow filesystem.
    const cutProcess = new LocalMotionJobGovernor(UNHURRIED, services(9001));
    const cliProcess = new LocalMotionJobGovernor(UNHURRIED, services(9002));

    let releaseFirst!: () => void;
    let reportStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstStarted = new Promise<void>((resolve) => { reportStarted = resolve; });
    const started: string[] = [];

    const first = cutProcess.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async () => {
      started.push("cut");
      reportStarted();
      await firstGate;
    });
    await firstStarted;

    const second = cliProcess.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async () => {
      started.push("cli");
    });
    try {
      // Give the second process room to admit itself if the cap were still process-local.
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(started).toEqual(["cut"]);
      expect(cliProcess.snapshot()).toMatchObject({ machineWide: true });
    } finally {
      releaseFirst();
    }
    await first;
    await second;
    expect(started).toEqual(["cut", "cli"]);
  });

  it("reports machineWide false when coordination is deliberately off", async () => {
    const governor = new LocalMotionJobGovernor(POLICY, { freeScratchBytes: async () => 1_000, leases: null });
    // A single-process embedder can opt out; the snapshot must say so rather than imply a
    // machine-wide guarantee it is not making.
    expect(governor.snapshot()).toMatchObject({ machineWide: false });
    await governor.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async () => undefined);
  });
  it("records the caller identity a host supplied, so per-owner visibility is not inert", async () => {
    // Regression: acquireLease accepted callerId and never forwarded it to claim(). It type-checked
    // silently because claim treats callerId as optional and defaults to "unattributed", so every
    // job landed in one shared bucket and the whole owner boundary did nothing.
    const leaseRoot = join(fixture.root, "caller-leases");
    const leases = new MotionJobLeaseDirectory({ leaseRoot, pid: 7001, isProcessAlive: () => true });
    // The operation reads the lease directory, which can outlast POLICY's one-second budget on Windows.
    const governor = new LocalMotionJobGovernor(UNHURRIED, { freeScratchBytes: async () => 1_000, leases });

    let observed: string[] = [];
    await governor.run(
      { lane: "browser", operation: "browser.preview.frames", scratchRoot: fixture.scratchRoot, callerId: "cut:workspace-7" },
      async () => { observed = (await leases.readLiveLeases()).map((entry) => entry.callerId); }
    );

    expect(observed).toEqual(["cut:workspace-7"]);
  });

  it("falls back to an explicit unattributed owner when the host supplies none", async () => {
    const leaseRoot = join(fixture.root, "anon-leases");
    const leases = new MotionJobLeaseDirectory({ leaseRoot, pid: 7002, isProcessAlive: () => true });
    const governor = new LocalMotionJobGovernor(UNHURRIED, { freeScratchBytes: async () => 1_000, leases });

    let observed: string[] = [];
    await governor.run(
      { lane: "browser", operation: "browser.preview.frames", scratchRoot: fixture.scratchRoot },
      async () => { observed = (await leases.readLiveLeases()).map((entry) => entry.callerId); }
    );

    // Unattributed work still has AN owner, so it cannot accidentally match a named caller's query.
    expect(observed).toEqual(["unattributed"]);
  });
});

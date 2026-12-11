import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionJobLeaseDirectory, type LeaseClaimResult } from "./job-lease";
import { MotionJobLeaseRunStorage } from "./job-lease-run-storage";
import { LocalMotionJobGovernor, type LocalMotionJobPolicy } from "./job-governor";

const policy: LocalMotionJobPolicy = {
  maxConcurrentJobs: 1,
  maxQueueDepth: 2,
  maxQueueWaitMs: 100,
  maxWallClockMs: 1_000,
  minFreeScratchBytes: 0,
  scratchReservationBytes: 0,
  maxProcessTreeRssBytes: 64 * 1024 * 1024,
  rssPollIntervalMs: 25,
};
const request = { lane: "other", operation: "test.queue", scratchRoot: "." } as const;
const scratchServices = {
  prepareScratchRoot: async (root: string) => root,
  freeScratchBytes: async () => 1_000,
};
const timeout = { code: "job_queue_timeout" };

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function stubLeases() {
  const leases = new MotionJobLeaseDirectory();
  const announce = vi.spyOn(leases, "announce").mockImplementation(async ({ jobId }) => ({
    jobId, runNonce: "0".repeat(32),
  }));
  vi.spyOn(leases, "release").mockResolvedValue(undefined);
  const claim = vi.spyOn(leases, "claim").mockImplementation(async ({ run }) => ({
    admitted: true, machineWide: true, observed: 1, rank: 0, run: run ?? null,
  }));
  return { leases, announce, claim };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("governor queue deadline", () => {
  it("cancels a denied machine-wide claim without retrying or leaking the local slot", async () => {
    vi.useFakeTimers();
    const { leases, claim } = stubLeases();
    claim.mockImplementation(async ({ run }) => ({
      admitted: false, machineWide: true, observed: 2, rank: 1, run: run ?? null,
    }));
    const governor = new LocalMotionJobGovernor(policy, { ...scratchServices, leases });
    const abort = new AbortController();
    const work = vi.fn(async () => {});
    const run = governor.run({ ...request, signal: abort.signal }, work);
    const cancelled = expect(run).rejects.toMatchObject({
      code: "job_cancelled",
      message: "Motion job was cancelled while waiting for machine-wide capacity.",
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(claim).toHaveBeenCalledOnce();
    abort.abort();
    await cancelled;
    await vi.advanceTimersByTimeAsync(policy.maxQueueWaitMs);
    expect(claim).toHaveBeenCalledOnce();
    expect(leases.release).toHaveBeenCalledOnce();
    expect(work).not.toHaveBeenCalled();
    expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0 });
  });

  it("counts time spent announcing against the local queue wait", async () => {
    vi.useFakeTimers();
    const { leases, announce, claim } = stubLeases();
    const governor = new LocalMotionJobGovernor(policy, { ...scratchServices, leases });
    const firstGate = deferred();
    const first = governor.run(request, () => firstGate.promise);
    await vi.advanceTimersByTimeAsync(0);
    announce.mockImplementationOnce(async ({ jobId }) => {
      await new Promise((resolve) => setTimeout(resolve, 75));
      return { jobId, runNonce: "1".repeat(32) };
    });
    const work = vi.fn(async () => {});
    const queued = governor.run(request, work).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(75);
    expect(governor.snapshot().queuedJobs).toBe(1);

    await vi.advanceTimersByTimeAsync(25);
    const queuedAtDeadline = governor.snapshot().queuedJobs;
    firstGate.resolve();
    await first;

    expect(await queued).toMatchObject(timeout);
    expect(queuedAtDeadline).toBe(0);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(work).not.toHaveBeenCalled();
  });

  it("checks a local-only handoff even if the queue timer has not run", async () => {
    vi.useFakeTimers();
    const governor = new LocalMotionJobGovernor(policy, { ...scratchServices, leases: null });
    const firstGate = deferred();
    const first = governor.run(request, () => firstGate.promise);
    await vi.advanceTimersByTimeAsync(0);
    const work = vi.fn(async () => {});
    const queued = governor.run(request, work).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(governor.snapshot().queuedJobs).toBe(1);

    // Advance the clock before the waiter timer gets a turn.
    vi.setSystemTime(Date.now() + policy.maxQueueWaitMs);
    firstGate.resolve();
    await first;

    expect(await queued).toMatchObject(timeout);
    expect(work).not.toHaveBeenCalled();
    expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0 });
  });

  it("caps lease jitter at the queue deadline after waiting for a local slot", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const { leases, claim } = stubLeases();
    const governor = new LocalMotionJobGovernor(policy, { ...scratchServices, leases });
    const firstGate = deferred();
    const first = governor.run(request, () => firstGate.promise);
    await vi.advanceTimersByTimeAsync(0);
    claim.mockImplementationOnce(async ({ run }) => ({
      admitted: false, machineWide: true, observed: 2, rank: 1, run: run ?? null,
    }));
    const queuedAt = Date.now();
    const work = vi.fn(async () => {});
    const queued = governor.run(request, work).then(
      (value) => ({ value, elapsed: Date.now() - queuedAt }),
      (error: unknown) => ({ error, elapsed: Date.now() - queuedAt }),
    );
    await vi.advanceTimersByTimeAsync(75);
    expect(governor.snapshot().queuedJobs).toBe(1);
    firstGate.resolve();
    await first;
    await vi.advanceTimersByTimeAsync(200);

    expect(await queued).toMatchObject({ error: timeout, elapsed: policy.maxQueueWaitMs });
    expect(claim).toHaveBeenCalledTimes(2);
    expect(work).not.toHaveBeenCalled();
    expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0 });
  });

  it.each([70, 100])("retries a vanished run with a replacement claim settling at %i ms", async (settledMs) => {
    const root = await mkdtemp(join(tmpdir(), "shellx-motion-queue-test-"));
    try {
      let now = Date.now();
      const leaseRoot = join(root, "leases");
      const services = { leaseRoot, now: () => now };
      const leases = new MotionJobLeaseDirectory(services);
      const peer = new MotionJobLeaseDirectory(services);
      const claim = leases.claim.bind(leases);
      const readLive = leases.readLiveLeases.bind(leases);
      const results: LeaseClaimResult[] = [];
      const claims = vi.spyOn(leases, "claim").mockImplementation(async (input) => {
        if (results.length === 0) {
          const storage = new MotionJobLeaseRunStorage(leaseRoot, process.pid);
          const path = storage.recordPath(input.run!);
          vi.spyOn(leases, "readLiveLeases").mockImplementationOnce(async () => {
            const live = await readLive();
            await rm(dirname(path), { recursive: true });
            return live;
          });
        }
        const result = await claim(input);
        now += results.length === 0 ? 20 : settledMs - 20;
        results.push(result);
        return result;
      });
      const governor = new LocalMotionJobGovernor(policy, { ...scratchServices, leases, now: () => now });
      const work = vi.fn(async () => {
        await expect(readLive()).resolves.toMatchObject([{ ...results[1]?.run, callerId: "caller-a", admitted: true }]);
        await expect(peer.claim({ ...request, jobId: "job-peer", limit: 1 }))
          .resolves.toMatchObject({ admitted: false, machineWide: true });
        return "rendered";
      });
      const result = await governor.run({ ...request, callerId: "caller-a" }, work).catch((error: unknown) => error);

      expect(results[0]).toMatchObject({ admitted: false, machineWide: true, run: null });
      if (settledMs < policy.maxQueueWaitMs) {
        expect(result).toMatchObject({ value: "rendered", evidence: { queueWaitMs: settledMs } });
        expect(work).toHaveBeenCalledOnce();
      } else {
        expect(result).toMatchObject(timeout);
        expect(work).not.toHaveBeenCalled();
      }
      expect(results).toHaveLength(2);
      expect(results[1]).toMatchObject({ admitted: true, machineWide: true, run: { jobId: claims.mock.calls[0]?.[0].jobId } });
      expect(results[1]?.run?.runNonce).not.toBe(claims.mock.calls[0]?.[0].run?.runNonce);
      await expect(readLive()).resolves.toEqual([]);
      expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0, machineWide: true });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([60, 100])("accounts for real lease admission settling after %i ms", async (claimMs) => {
    const root = await mkdtemp(join(tmpdir(), "shellx-motion-queue-test-"));
    try {
      let now = Date.now();
      const leases = new MotionJobLeaseDirectory({ leaseRoot: join(root, "leases"), now: () => now });
      const claim = leases.claim.bind(leases);
      let promotion: LeaseClaimResult | undefined;
      vi.spyOn(leases, "claim").mockImplementation(async (input) => {
        promotion = await claim(input);
        // Model the governor observing the real promotion after its filesystem work settles.
        now += claimMs;
        return promotion;
      });
      const governor = new LocalMotionJobGovernor(policy, { ...scratchServices, leases, now: () => now });
      const work = vi.fn(async () => { now += 7; });
      const result = await governor.run(request, work).catch((error: unknown) => error);

      expect(promotion).toMatchObject({ admitted: true, machineWide: true });
      expect(await leases.readLiveLeases()).toEqual([]);
      expect(governor.snapshot()).toMatchObject({ activeJobs: 0, queuedJobs: 0 });
      if (claimMs < policy.maxQueueWaitMs) {
        expect(result).toMatchObject({ evidence: { queueWaitMs: claimMs, durationMs: 7 } });
        expect(work).toHaveBeenCalledOnce();
      } else {
        expect(result).toMatchObject(timeout);
        expect(work).not.toHaveBeenCalled();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach } from "vitest";
import type { LocalMotionJobPolicy } from "./job-governor";

export const POLICY: LocalMotionJobPolicy = {
  maxConcurrentJobs: 1,
  maxQueueDepth: 2,
  maxQueueWaitMs: 1_000,
  maxWallClockMs: 1_000,
  minFreeScratchBytes: 100,
  scratchReservationBytes: 50,
  maxProcessTreeRssBytes: 64 * 1024 * 1024,
  rssPollIntervalMs: 25,
};

/**
 * POLICY for tests that do not measure a time budget. Windows re-checks route ACLs on every lease
 * operation, so admission, a lease read, or another job's admission while one waits on a gate can
 * outlast one second; that must not surface as a spurious queue or wall-clock failure.
 */
export const UNHURRIED: LocalMotionJobPolicy = { ...POLICY, maxQueueWaitMs: 30_000, maxWallClockMs: 30_000 };

export function useGovernorFixture() {
  let root: string;
  const workerLeaseRoot = process.env.SHELLX_MOTION_LEASE_ROOT;

  // Keep the scratch and lease paths together so a failed test cannot affect the next test.
  beforeEach(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), "shellx-motion-governor-test-"));
    process.env.SHELLX_MOTION_LEASE_ROOT = join(root, "leases");
  });
  afterEach(async () => {
    if (workerLeaseRoot === undefined) delete process.env.SHELLX_MOTION_LEASE_ROOT;
    else process.env.SHELLX_MOTION_LEASE_ROOT = workerLeaseRoot;
    await rm(root, { recursive: true, force: true });
  });
  return {
    get root() { return root; },
    get scratchRoot() { return join(root, "scratch"); }
  };
}

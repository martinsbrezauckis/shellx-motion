import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import type { LocalMotionJobPolicy } from "./job-governor";
import { MotionJobLeaseDirectory } from "./job-lease";
import { MotionJobRegistry, type MotionJobRecord } from "./job-registry";
import { MotionJobView } from "./job-view";

export const POLICY: LocalMotionJobPolicy = {
  maxConcurrentJobs: 1,
  maxQueueDepth: 4,
  maxQueueWaitMs: 2_000,
  maxWallClockMs: 2_000,
  minFreeScratchBytes: 100,
  scratchReservationBytes: 50,
  maxProcessTreeRssBytes: 64 * 1024 * 1024,
  rssPollIntervalMs: 25,
};

const tempRoots: string[] = [];
afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

export async function registryTestRoot() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "shellx-motion-job-registry-"));
  tempRoots.push(root);
  return root;
}

export async function stores(clock?: { now: number }) {
  const root = await registryTestRoot();
  const now = clock ? () => clock.now : undefined;
  const leases = new MotionJobLeaseDirectory({ leaseRoot: join(root, "leases"), ...(now ? { now } : {}) });
  const records = new MotionJobRegistry({ recordRoot: join(root, "records"), ...(now ? { now } : {}) });
  return { root, leases, records, view: new MotionJobView({ leases, records }) };
}

/**
 * A record that is inside the retention window.
 *
 * Times are relative to now on purpose: an absolute fixture near the epoch is older than the
 * seven-day bound, so logical retention hides it from a query and every read of it answers
 * job_unknown for reasons that have nothing to do with what the test is checking.
 */
export const NOW = Date.now();
export function endedRecord(overrides: Partial<MotionJobRecord> & Pick<MotionJobRecord, "jobId">): MotionJobRecord {
  const endedAtMs = overrides.endedAtMs ?? NOW - 1_000;
  return {
    schema: "shellx-motion/job-record@1",
    callerId: "cut:workspace-7",
    lane: "ffmpeg",
    operation: "render.final",
    lifecycle: "ended",
    outcome: "succeeded",
    createdAtMs: overrides.createdAtMs ?? endedAtMs - 2_000,
    startedAtMs: overrides.startedAtMs ?? endedAtMs - 1_990,
    endedAtMs,
    durationMs: 990,
    queueWaitMs: 10,
    warnings: [],
    ...overrides
  };
}

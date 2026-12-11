/**
 * Ordering and counting rules for machine-wide lease admission.
 *
 * Role: pure functions over a snapshot of the lease directory, shared by the claim step that ranks a
 * request and the verification step that proves the cap still held after the request promoted
 * itself. Both steps must agree on what a holder is and on the order, or the argument below stops
 * being one.
 *
 * Why promote-then-verify holds the cap without a lock (job-lease.ts, `MotionJobLeaseDirectory.claim`):
 * every promotion is published by an atomic rename that has completed before the promoter lists the
 * directory again. Suppose more than `limit` claims were holding at one instant, and take the one
 * whose promotion was published last. Every other holder had already published and was still
 * holding, so this one's verification listing contains all of them, finds `limit` or more other
 * holders, and demotes instead of returning admitted. That contradicts the premise, so at most
 * `limit` claims can be admitted at once. The ranking snapshot is only a fairness filter; it can be
 * stale without weakening this. Two claimants that each see the other both demote, which is safe,
 * and the governor's jittered retry settles it. The argument assumes only what the ranking always
 * assumed: a rename completed by one process is visible to a listing another process starts later on
 * the same machine, which local filesystems provide.
 *
 * A lock file was rejected on purpose. Stealing a stale lock has its own ABA race (a slow stealer can
 * remove the lock a faster one just created), and a holder that dies inside the critical section
 * stalls every process until the staleness timeout. Here a promoter that dies is reaped by the same
 * liveness rule as any other lease, and no state exists that can stay held.
 *
 * Dependencies: lease record types only.
 */
import { compareMotionJobLeaseRunNonce, type MotionJobLeaseRun } from "./job-lease-run-storage";
import type { MotionJobLeaseRecord } from "./job-lease-types";

/**
 * Admission candidates in the total order every process derives identically from one directory.
 *
 * Host jobs are reporting records, not admissions: one `shellx-motion render` is a host job PLUS the
 * several governed operations it performs, and counting the reporting record against capacity would
 * let a progress entry block the very work it describes. Observed directly — two host jobs filled a
 * cap of two, and every real render then waited out its queue deadline.
 *
 * Holders sort ahead of pending claims, then oldest request, jobId and run nonce — the last three
 * break ties without a coordinator. Holders-first is what makes the order converge rather than
 * merely look fair: without it a late claim whose jobId sorted lower would out-rank work that is
 * already running, and both would proceed.
 */
export function orderMotionJobLeaseAdmissions(live: readonly MotionJobLeaseRecord[]): MotionJobLeaseRecord[] {
  return live
    .filter((entry) => entry.visibility !== "host")
    .sort((left, right) =>
      Number(right.admitted) - Number(left.admitted)
      || left.startedAtMs - right.startedAtMs
      || (left.jobId < right.jobId ? -1 : left.jobId > right.jobId ? 1 : 0)
      || compareMotionJobLeaseRunNonce(left.runNonce, right.runNonce));
}

/** Whether a lease record is the exact run (job id AND nonce) a caller holds the capability for. */
export function isMotionJobLeaseRun(entry: MotionJobLeaseRecord, run: MotionJobLeaseRun): boolean {
  return entry.jobId === run.jobId && entry.runNonce === run.runNonce;
}

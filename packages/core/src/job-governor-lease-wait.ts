import { LocalMotionJobError } from "./job-governor-evidence";
import type { MotionJobLeaseDirectory, MotionJobLeaseRun } from "./job-lease";

/** Return the first work timestamp, including when a degraded directory admits local-only work. */
export async function acquireLease(
  leases: MotionJobLeaseDirectory,
  input: Omit<Parameters<MotionJobLeaseDirectory["claim"]>[0], "run">,
  lease: { run: MotionJobLeaseRun | null },
  signal: AbortSignal | undefined,
  deadlineAtMs: number,
  now: () => number,
): Promise<number> {
  for (let attempt = 1; now() < deadlineAtMs; attempt += 1) {
    // A denied claim keeps its queue position while its run still exists.
    // Without a run, the next claim announces a fresh one within the same deadline.
    const claim = await leases.claim({ ...input, retainPending: true, ...(lease.run ? { run: lease.run } : {}) });
    if (claim.machineWide) lease.run = claim.run;
    const settledAtMs = now();
    const remainingMs = deadlineAtMs - settledAtMs;
    if (!claim.machineWide || claim.admitted) {
      if (remainingMs > 0) return settledAtMs;
      break;
    }
    // Preserve the waiting-specific cancellation error for denied claims.
    if (signal?.aborted) throw leaseWaitCancelled();
    if (remainingMs <= 0) break;
    await waitBeforeRetry(attempt, signal, remainingMs);
  }
  throw new LocalMotionJobError("job_queue_timeout", "Motion job waited for machine-wide capacity past its queue deadline.");
}

/** Jitter avoids lockstep retries. Only the unused submission budget is available for sleeping. */
async function waitBeforeRetry(attempt: number, signal: AbortSignal | undefined, remainingMs: number): Promise<void> {
  const base = Math.min(50 * 2 ** Math.min(attempt, 5), 1_000);
  const delay = Math.min(remainingMs, base / 2 + Math.random() * (base / 2));
  await new Promise<void>((resolveWait, rejectWait) => {
    // Keep an otherwise idle process alive while it waits on machine-wide capacity.
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolveWait();
    }, delay);
    const onAbort = () => {
      clearTimeout(timer);
      rejectWait(leaseWaitCancelled());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function leaseWaitCancelled(): LocalMotionJobError {
  return new LocalMotionJobError("job_cancelled", "Motion job was cancelled while waiting for machine-wide capacity.");
}

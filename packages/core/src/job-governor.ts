import { resolve } from "node:path";
import { currentMotionHostJob } from "./host-job";
import { acquireLease } from "./job-governor-lease-wait";
import {
  evidenceState, finalizeEvidence, LocalMotionJobError, validateProcessContainmentEvidence,
  type LocalMotionJobContext, type LocalMotionJobExecution, type LocalMotionJobGovernorServices,
  type LocalMotionJobLane, type LocalMotionJobRequest, type LocalMotionProcessContainmentEvidence, type MutableEvidence,
} from "./job-governor-evidence";
import { freeScratchBytes, prepareLocalMotionScratchRoot, processTreeRssBytes, processTreeRssScope } from "./job-governor-resource-limits";
import { MotionJobLeaseDirectory, LEASE_HEARTBEAT_INTERVAL_MS, type MotionJobLeaseRun, UNATTRIBUTED_CALLER_ID } from "./job-lease";
import { assertMotionJobId, mintMotionJobId } from "./job-registry";
import { localMotionJobPolicyFromEnvironment, validateLocalMotionJobPolicy, type LocalMotionJobPolicy } from "./local-motion-job-policy";
import { validateRuntimeSandboxEvidence, type LocalMotionRuntimeSandboxEvidence } from "./runtime-sandbox-evidence";

export { LocalMotionJobError } from "./job-governor-evidence";
export type {
  LocalMotionJobContext, LocalMotionJobErrorCode, LocalMotionJobExecution,
  LocalMotionJobGovernorServices, LocalMotionJobLane, LocalMotionJobRequest, LocalMotionProcessContainmentEvidence,
} from "./job-governor-evidence";
export {
  assertLocalMotionFrameBudget, assertLocalMotionFrameCountBudget, freeScratchBytes,
  motionDocumentBudgetError, motionDocumentFrameCount, MOTION_DOCUMENT_LIMITS,
  prepareLocalMotionScratchRoot, processTreeRssBytes, sumBoundedProcessTreeRss,
} from "./job-governor-resource-limits";
export { localMotionJobPolicyFromEnvironment } from "./local-motion-job-policy";
export type { LocalMotionJobPolicy } from "./local-motion-job-policy";
export type {
  ChromiumRuntimeSandboxEvidence,
  LinuxBubblewrapRuntimeSandboxEvidence,
  LocalMotionRuntimeSandboxEvidence,
} from "./runtime-sandbox-evidence";

export interface LocalMotionJobEvidence {
  schema: "shellx-motion/local-job-resources@1";
  jobId: string;
  lane: LocalMotionJobLane;
  operation: string;
  state: "passed" | "cancelled" | "queue_timeout" | "deadline_exceeded" | "rss_limit_exceeded" | "scratch_path_unsafe" | "scratch_budget_failed" | "input_budget_exceeded" | "failed";
  queueWaitMs: number;
  durationMs: number;
  policy: LocalMotionJobPolicy;
  scratch: {
    pathSafety: "canonical-no-symlink";
    freeBytesAtStart: number;
    reservedBytes: number;
    minFreeBytes: number;
  };
  peakProcessTreeRssBytes: number;
  watchedProcessCount: number;
  rssScope: "process-tree" | "root-process" | "unavailable";
  processContainment?: LocalMotionProcessContainmentEvidence;
  sandbox?: LocalMotionRuntimeSandboxEvidence;
}

interface QueueWaiter {
  resolve: (admittedAtMs: number) => void;
  deadlineAtMs: number;
  reject: (error: Error) => void;
  signal?: AbortSignal;
  abort?: () => void;
  timer?: NodeJS.Timeout;
}

/** Shared in-process admission for renderer lanes, with optional machine-wide coordination. */
export class LocalMotionJobGovernor {
  private activeJobs = 0;
  private readonly queue: QueueWaiter[] = [];
  // Reservations are deliberately process-global rather than path-keyed. Two different scratch
  // directories commonly share one filesystem; conservative global accounting avoids overbooking.
  private reservedScratchBytes = 0;
  // With coordination disabled, each process has its own concurrency and memory limits.
  private readonly leases: MotionJobLeaseDirectory | null;
  constructor(
    readonly policy: LocalMotionJobPolicy = localMotionJobPolicyFromEnvironment(),
    private readonly services: LocalMotionJobGovernorServices = {}
  ) {
    validateLocalMotionJobPolicy(policy);
    this.leases = services.leases === undefined ? new MotionJobLeaseDirectory() : services.leases;
  }

  snapshot(): { activeJobs: number; queuedJobs: number; policy: LocalMotionJobPolicy; machineWide: boolean } {
    return {
      activeJobs: this.activeJobs,
      queuedJobs: this.queue.length,
      policy: { ...this.policy },
      // False means the cap is only bounded within this process — either coordination is off, or
      // it failed and the governor degraded rather than refusing to run.
      machineWide: this.leases !== null && !this.leases.isDegraded
    };
  }

  async run<T>(request: LocalMotionJobRequest, operation: (context: LocalMotionJobContext) => Promise<T>): Promise<LocalMotionJobExecution<T>> {
    const queuedAtMs = this.now();
    const operationId = boundedOperation(request.operation);
    const policy = { ...this.policy, ...request.policy };
    validateLocalMotionJobPolicy(policy);
    const queueDeadlineAtMs = queuedAtMs + policy.maxQueueWaitMs;
    // Use one id for the lease, resource evidence and terminal record.
    const jobId = request.jobId === undefined ? mintMotionJobId(queuedAtMs) : assertMotionJobId(request.jobId);
    const callerId = request.callerId ?? UNATTRIBUTED_CALLER_ID;

    // Announce before local contention to establish machine-wide order. Resource leases are
    // internal and omitted from host job listings.
    const leases = this.leases;
    const lease = {
      run: await leases?.announce({ jobId, lane: request.lane, operation: operationId, callerId, visibility: "internal" }) ?? null,
    };
    // Refresh whichever run the governor currently holds without keeping the process alive.
    const leaseHeartbeat = leases && !leases.isDegraded ? setInterval(() => {
      if (lease.run) void leases.heartbeat(lease.run);
    }, LEASE_HEARTBEAT_INTERVAL_MS) : undefined;
    leaseHeartbeat?.unref?.();

    try {
      return await this.runAnnounced(request, operation, { jobId, operationId, policy, queuedAtMs, queueDeadlineAtMs, lease });
    } finally {
      if (leaseHeartbeat) clearInterval(leaseHeartbeat);
      if (lease.run) await leases?.release(lease.run);
    }
  }

  private async runAnnounced<T>(
    request: LocalMotionJobRequest,
    operation: (context: LocalMotionJobContext) => Promise<T>,
    identity: { jobId: string; operationId: string; policy: LocalMotionJobPolicy; queuedAtMs: number; queueDeadlineAtMs: number; lease: { run: MotionJobLeaseRun | null } }
  ): Promise<LocalMotionJobExecution<T>> {
    const { jobId, operationId, policy, queuedAtMs, queueDeadlineAtMs, lease } = identity;
    let startedAtMs = await this.acquireSlot(request.signal, queueDeadlineAtMs);
    // Machine-wide admission follows the local slot so each process bounds its outstanding claims.
    // The run's outer cleanup releases the announced lease even if its promotion settles too late.
    try {
      if (this.leases) {
        startedAtMs = await acquireLease(this.leases, {
          jobId,
          lane: request.lane,
          operation: operationId,
          limit: policy.maxConcurrentJobs,
          ...(request.callerId ? { callerId: request.callerId } : {}),
        }, lease, request.signal, queueDeadlineAtMs, () => this.now());
      }
    } catch (error) {
      this.releaseSlot();
      throw error;
    }
    const requestedScratchRoot = resolve(request.scratchRoot);
    let admittedScratchRoot = requestedScratchRoot;
    let reserved = false;
    let monitor: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout | undefined;
    let pendingRssSample: Promise<void> | null = null;
    const controller = new AbortController();
    const watchedPids = new Set<number>();
    const mutable: MutableEvidence = {
      jobId,
      lane: request.lane,
      operation: operationId,
      policy,
      queuedAtMs,
      startedAtMs,
      freeBytesAtStart: 0,
      peakProcessTreeRssBytes: 0,
      watchedProcessCount: 0,
      rssScope: processTreeRssScope(),
    };
    const relayAbort = () => abortOnce(controller, request.signal?.reason instanceof Error
      ? request.signal.reason
      : new LocalMotionJobError("job_cancelled", "Motion job was cancelled by its caller."));
    request.signal?.addEventListener("abort", relayAbort, { once: true });
    if (request.signal?.aborted) relayAbort();

    try {
      // The moment real capacity is held, the host job that asked for this work stops waiting and
      // starts working. Keep this inside the slot-release finally: an onRunning persistence guard
      // may reject, and that must not strand the in-process capacity slot it already acquired.
      await currentMotionHostJob()?.markRunning();
      let freeBytes: number;
      try {
        admittedScratchRoot = await (this.services.prepareScratchRoot ?? prepareLocalMotionScratchRoot)(requestedScratchRoot);
        freeBytes = await (this.services.freeScratchBytes ?? freeScratchBytes)(admittedScratchRoot);
      } catch (error) {
        if (error instanceof LocalMotionJobError) throw error;
        throw new LocalMotionJobError("job_scratch_budget_failed", "Motion job scratch capacity could not be established.");
      }
      if (controller.signal.aborted) throw controller.signal.reason;
      mutable.freeBytesAtStart = freeBytes;
      const required = policy.minFreeScratchBytes + this.reservedScratchBytes + policy.scratchReservationBytes;
      if (freeBytes < required) {
        throw new LocalMotionJobError(
          "job_scratch_budget_failed",
          `Motion job requires ${required} free scratch bytes but only ${freeBytes} are available.`
        );
      }
      this.reservedScratchBytes += policy.scratchReservationBytes;
      reserved = true;

      deadline = setTimeout(() => {
        abortOnce(controller, new LocalMotionJobError("job_deadline_exceeded", `Motion job exceeded its ${policy.maxWallClockMs}ms wall-clock budget.`));
      }, policy.maxWallClockMs);
      deadline.unref?.();

      const sampleRss = async () => {
        if (controller.signal.aborted || watchedPids.size === 0) return;
        let total = 0;
        for (const pid of watchedPids) {
          total += Math.max(0, await (this.services.processTreeRssBytes ?? processTreeRssBytes)(pid));
        }
        mutable.peakProcessTreeRssBytes = Math.max(mutable.peakProcessTreeRssBytes, total);
        mutable.watchedProcessCount = watchedPids.size;
        if (total > policy.maxProcessTreeRssBytes) {
          abortOnce(controller, new LocalMotionJobError(
            "job_rss_limit_exceeded",
            `Motion job process tree exceeded its ${policy.maxProcessTreeRssBytes}-byte RSS budget.`
          ));
        }
      };
      const triggerRssSample = (): Promise<void> => {
        if (!pendingRssSample) {
          pendingRssSample = sampleRss().finally(() => { pendingRssSample = null; });
        }
        return pendingRssSample;
      };
      monitor = setInterval(() => void triggerRssSample().catch(() => {
        abortOnce(controller, new LocalMotionJobError("job_rss_inspection_failed", "Motion job RSS inspection failed."));
      }), policy.rssPollIntervalMs);
      monitor.unref?.();

      const value = await operation({
        jobId: mutable.jobId,
        signal: controller.signal,
        scratchRoot: admittedScratchRoot,
        watchProcess(pid) {
          if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Motion job process id must be a positive safe integer.");
          watchedPids.add(pid);
          mutable.watchedProcessCount = watchedPids.size;
          void triggerRssSample().catch(() => {
            abortOnce(controller, new LocalMotionJobError("job_rss_inspection_failed", "Motion job RSS inspection failed."));
          });
        },
        reportProcessContainment(evidence) {
          if (mutable.processContainment) throw new Error("Motion job process containment was already reported.");
          mutable.processContainment = validateProcessContainmentEvidence(evidence);
        },
        reportSandbox(evidence) {
          if (mutable.sandbox) throw new Error("Motion job runtime sandbox was already reported.");
          mutable.sandbox = validateRuntimeSandboxEvidence(evidence);
        },
      });
      await triggerRssSample();
      if (controller.signal.aborted) throw controller.signal.reason;
      return { value, evidence: finalizeEvidence(mutable, "passed", this.now()) };
    } catch (error) {
      const reason = controller.signal.aborted ? controller.signal.reason : error;
      const state = request.signal?.aborted ? "cancelled" : evidenceState(reason);
      const evidence = finalizeEvidence(mutable, state, this.now());
      if (reason instanceof LocalMotionJobError) {
        throw new LocalMotionJobError(reason.code, reason.message, evidence);
      }
      throw error;
    } finally {
      if (monitor) clearInterval(monitor);
      if (deadline) clearTimeout(deadline);
      request.signal?.removeEventListener("abort", relayAbort);
      if (reserved) {
        this.reservedScratchBytes = Math.max(0, this.reservedScratchBytes - policy.scratchReservationBytes);
      }
      this.releaseSlot();
    }
  }

  private now(): number {
    return this.services.now?.() ?? Date.now();
  }

  private async acquireSlot(signal: AbortSignal | undefined, deadlineAtMs: number): Promise<number> {
    if (signal?.aborted) throw new LocalMotionJobError("job_cancelled", "Motion job was cancelled before admission.");
    const now = this.now();
    const remainingMs = deadlineAtMs - now;
    if (remainingMs <= 0) throw localQueueTimeout();
    if (this.activeJobs < this.policy.maxConcurrentJobs) {
      this.activeJobs += 1;
      return now;
    }
    if (this.queue.length >= this.policy.maxQueueDepth) {
      throw new LocalMotionJobError("job_queue_full", `Motion job queue is full (${this.policy.maxQueueDepth}).`);
    }
    return await new Promise<number>((resolveWait, rejectWait) => {
      const waiter: QueueWaiter = {
        resolve: resolveWait,
        reject: rejectWait,
        signal,
        deadlineAtMs,
      };
      const remove = () => {
        const index = this.queue.indexOf(waiter);
        if (index >= 0) this.queue.splice(index, 1);
        if (waiter.timer) clearTimeout(waiter.timer);
        signal?.removeEventListener("abort", waiter.abort!);
      };
      waiter.abort = () => {
        remove();
        rejectWait(new LocalMotionJobError("job_cancelled", "Motion job was cancelled while queued."));
      };
      waiter.timer = setTimeout(() => {
        remove();
        rejectWait(localQueueTimeout());
      }, remainingMs);
      waiter.timer.unref?.();
      signal?.addEventListener("abort", waiter.abort, { once: true });
      this.queue.push(waiter);
      if (signal?.aborted) waiter.abort();
    });
  }

  private releaseSlot(): void {
    this.activeJobs = Math.max(0, this.activeJobs - 1);
    while (this.queue.length > 0) {
      const waiter = this.queue.shift()!;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.signal?.removeEventListener("abort", waiter.abort!);
      const admittedAtMs = this.now();
      // The timer may be ready but still waiting for its turn when another job releases the slot.
      if (admittedAtMs >= waiter.deadlineAtMs) {
        waiter.reject(localQueueTimeout());
        continue;
      }
      this.activeJobs += 1;
      waiter.resolve(admittedAtMs);
      return;
    }
  }
}

export const defaultLocalMotionJobGovernor = new LocalMotionJobGovernor();

function localQueueTimeout(): LocalMotionJobError {
  return new LocalMotionJobError("job_queue_timeout", "Motion job waited for local capacity past its queue deadline.");
}

function boundedOperation(value: string): string {
  if (typeof value !== "string" || value.length < 1 || value.length > 128 || !/^[a-z0-9._:-]+$/i.test(value)) {
    throw new Error("Motion local job operation must be 1..128 safe identifier characters.");
  }
  return value;
}

function abortOnce(controller: AbortController, reason: Error): void {
  if (!controller.signal.aborted) controller.abort(reason);
}

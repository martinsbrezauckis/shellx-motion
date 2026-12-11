/**
 * Per-user, cross-process admission for local jobs. Rank the nonce-bound leases with holders
 * first, publish a promotion, then rescan to verify capacity. See job-lease-admission.ts.
 * Unusable coordination degrades to process-local counting with machineWide: false.
 */
import { rm } from "node:fs/promises";

import { isMotionJobLeaseRun, orderMotionJobLeaseAdmissions } from "./job-lease-admission";
import { defaultMotionJobLeaseRoot } from "./job-lease-root";
import {
  isMotionJobLeaseRunNonce,
  mintMotionJobLeaseRun,
  MotionJobLeaseRunStorage,
  readMotionJobLeaseRecord,
  readMotionJobLeaseRecordSettling,
  type MotionJobLeaseRun,
  writeMotionJobLeaseJsonAtomic
} from "./job-lease-run-storage";
import { visibleMotionJobLease, visibleMotionJobLeases } from "./job-lease-visibility";
import type { MotionJobFrameLane } from "./job-frame-lane";
import type { MotionJobLeaseRecord } from "./job-lease-types";
import { sha256 } from "./lifecycle-envelope-validation";

export { defaultMotionJobLeaseRoot, defaultMotionRuntimeRoot } from "./job-lease-root";
export type { MotionJobLeaseRun } from "./job-lease-run-storage";
export type { MotionJobLeaseRecord } from "./job-lease-types";

/** Owner recorded for work whose caller supplied no identity. */
export const UNATTRIBUTED_CALLER_ID = "unattributed";

/** A lease is considered abandoned once its holder stops refreshing it for this long. */
export const LEASE_STALE_AFTER_MS = 30_000;

/** How often a holder should refresh, comfortably inside LEASE_STALE_AFTER_MS. */
export const LEASE_HEARTBEAT_INTERVAL_MS = 5_000;

export interface MotionJobLeaseServices {
  now?: () => number;
  /** Overridden in tests; real implementation asks the OS whether the pid exists. */
  isProcessAlive?: (pid: number) => boolean;
  /** Overridden in tests and by hosts that place runtime state elsewhere. */
  leaseRoot?: string;
  pid?: number;
}

export interface LeaseClaimResult {
  /** True when this caller holds a machine-wide slot. */
  admitted: boolean;
  /** False when coordination was unavailable and process-local counting is the only bound. */
  machineWide: boolean;
  /** Live leases observed at decision time, including this caller's own when admitted. */
  observed: number;
  /** This caller's position in the machine-wide admission order, or null when uncoordinated. */
  rank: number | null;
  /** The per-run capability, or null when coordination is unavailable or the run vanished during a claim write. */
  run: MotionJobLeaseRun | null;
}

export class MotionJobLeaseDirectory {
  private readonly root: string;
  private readonly now: () => number;
  private readonly isProcessAlive: (pid: number) => boolean;
  private readonly pid: number;
  private readonly runs: MotionJobLeaseRunStorage;
  private degraded = false;

  constructor(services: MotionJobLeaseServices = {}) {
    this.root = services.leaseRoot ?? defaultMotionJobLeaseRoot();
    this.now = services.now ?? Date.now;
    this.isProcessAlive = services.isProcessAlive ?? defaultIsProcessAlive;
    this.pid = services.pid ?? process.pid;
    this.runs = new MotionJobLeaseRunStorage(this.root, this.pid);
  }

  /** True once coordination has failed and process-local counting is the only bound in force. */
  get isDegraded(): boolean {
    return this.degraded;
  }

  /** Make a waiting job visible and establish its queue order before it gets a slot. */
  async announce(input: {
    jobId: string;
    lane: string;
    frameLane?: MotionJobFrameLane;
    operation: string;
    /** Immutable host-derived render-plan identity, published with the first live lease only. */
    planFingerprint?: string;
    callerId?: string;
    visibility?: "host" | "internal";
    admitted?: boolean;
    cancelRequested?: { requestedBy: string; reason?: string; requestedAtMs: number };
    /** Reuse the capability returned by the first announce when promoting or retrying this run. */
    run?: MotionJobLeaseRun;
  }): Promise<MotionJobLeaseRun | null> {
    if (this.degraded) return null;
    const run = input.run;
    return run ? await this.runs.serialize(run, () => this.announceNow(input)) : await this.announceNow(input);
  }

  private async announceNow(input: Parameters<MotionJobLeaseDirectory["announce"]>[0]): Promise<MotionJobLeaseRun | null> {
    const now = this.now();
    const run = input.run ?? mintMotionJobLeaseRun(input.jobId);
    if (run.jobId !== input.jobId || !isMotionJobLeaseRunNonce(run.runNonce)) return null;
    try {
      // Keep request and first admission times so promotion preserves the reported queue wait.
      const existing = input.run ? await this.readRunLease(run) : null;
      if (input.run && (!existing || existing.jobId !== input.jobId || existing.runNonce !== run.runNonce)) return null;
      const carried = existing?.jobId === input.jobId ? existing : null;
      const requestedPlanFingerprint = input.planFingerprint === undefined
        ? undefined
        : sha256(input.planFingerprint, "Job lease planFingerprint");
      // The first announcement fixes the run's plan.
      if (carried && requestedPlanFingerprint !== undefined && requestedPlanFingerprint !== carried.planFingerprint) return null;
      const startedAtMs = carried?.startedAtMs ?? now;
      const admittedAtMs = carried?.admittedAtMs ?? now;
      const planFingerprint = carried?.planFingerprint ?? requestedPlanFingerprint;
      const record: MotionJobLeaseRecord = {
        schema: "shellx-motion/job-lease@1",
        jobId: input.jobId,
        runNonce: run.runNonce,
        pid: this.pid,
        lane: input.lane,
        ...(input.frameLane ? { frameLane: input.frameLane } : {}),
        operation: input.operation,
        ...(planFingerprint ? { planFingerprint } : {}),
        callerId: input.callerId ?? UNATTRIBUTED_CALLER_ID,
        visibility: input.visibility ?? "internal",
        startedAtMs,
        heartbeatAtMs: now,
        ...(input.admitted ? { admittedAtMs } : {}),
        ...(input.cancelRequested ?? carried?.cancelRequested
          ? { cancelRequested: input.cancelRequested ?? carried?.cancelRequested }
          : {}),
        admitted: input.admitted === true
      };
      if (input.run) {
        await writeMotionJobLeaseJsonAtomic(this.runs.recordPath(run), record, this.pid);
      } else {
        await this.runs.publish(run, record);
      }
      return run;
    } catch {
      this.degraded = true;
      return null;
    }
  }

  /** Try for a slot. retainPending keeps a rejected run visible without holding capacity. */
  async claim(input: {
    jobId: string;
    lane: string;
    operation: string;
    limit: number;
    callerId?: string;
    retainPending?: boolean;
    /** Capability returned by `announce` for this exact run. */
    run?: MotionJobLeaseRun;
  }): Promise<LeaseClaimResult> {
    if (this.degraded) return { admitted: true, machineWide: false, observed: 0, rank: null, run: null };
    const run = input.run ?? await this.announce({
      jobId: input.jobId,
      lane: input.lane,
      operation: input.operation,
      ...(input.callerId ? { callerId: input.callerId } : {})
    });
    if (!run) {
      return this.degraded
        ? { admitted: true, machineWide: false, observed: 0, rank: null, run: null }
        : { admitted: false, machineWide: true, observed: 0, rank: null, run: null };
    }
    return await this.runs.serialize(run, () => this.claimRun(run, input));
  }

  private async claimRun(run: MotionJobLeaseRun, input: Parameters<MotionJobLeaseDirectory["claim"]>[0]): Promise<LeaseClaimResult> {
    const uncoordinated: LeaseClaimResult = { admitted: true, machineWide: false, observed: 0, rank: null, run: null };
    if (this.degraded) return uncoordinated;
    try {
      const record = await this.readRunLease(run);
      // Admission requires a live record for this exact run and owner.
      if (!record || record.jobId !== input.jobId || record.pid !== this.pid) {
        return { admitted: false, machineWide: true, observed: 0, rank: null, run };
      }
      const live = orderMotionJobLeaseAdmissions(await (record.admitted ? this.scanLeases(run) : this.readLiveLeases()));
      const rank = live.findIndex((entry) => isMotionJobLeaseRun(entry, run));
      const result = { machineWide: true, observed: live.length, rank: rank < 0 ? null : rank, run };
      if (record.admitted) {
        const own = live[rank];
        if (!own?.admitted) return { ...result, admitted: false };
        if (live.filter((entry) => entry.admitted).length <= input.limit) return { ...result, admitted: true };
        const { admittedAtMs, ...pending } = own;
        const rejectedRun = await this.rejectAdmission(run, { ...pending, admitted: false }, input.retainPending === true);
        return { ...result, admitted: false, rank: rejectedRun ? result.rank : null, run: rejectedRun };
      }
      if (rank >= 0 && rank < input.limit) {
        return await this.promote(run, record, input.limit, input.retainPending === true, live.length, rank);
      }
      if (!input.retainPending) await this.release(run);
      return { ...result, admitted: false };
    } catch {
      this.degraded = true;
      return uncoordinated;
    }
  }

  /**
   * Ranking uses a snapshot. Publish before rescanning so competing claims can
   * see the promotion and yield if their combined holds exceed the cap.
   */
  private async promote(
    run: MotionJobLeaseRun, pending: MotionJobLeaseRecord, limit: number, retainPending: boolean, observed: number, rank: number
  ): Promise<LeaseClaimResult> {
    const uncoordinated: LeaseClaimResult = { admitted: true, machineWide: false, observed, rank, run: null };
    try {
      if (!await this.runs.writeAdmission(run, { ...pending, admitted: true, admittedAtMs: this.now() })) {
        return { admitted: false, machineWide: true, observed, rank: null, run: null };
      }
      let verified: MotionJobLeaseRecord[];
      try {
        verified = orderMotionJobLeaseAdmissions(await this.readLiveLeases());
      } catch (error) {
        await this.runs.release(run).catch(() => {});
        throw error;
      }
      // A missing or unreadable own record cannot prove admission.
      const own = verified.findIndex((entry) => isMotionJobLeaseRun(entry, run));
      const ownAdmitted = verified[own]?.admitted === true;
      const others = verified.filter((entry, index) => index !== own && entry.admitted).length;
      if (ownAdmitted && others < limit) return { admitted: true, machineWide: true, observed, rank, run };
      const rejectedRun = await this.rejectAdmission(run, pending, retainPending);
      return { admitted: false, machineWide: true, observed: verified.length, rank: rejectedRun && ownAdmitted ? others : null, run: rejectedRun };
    } catch {
      this.degraded = true;
      return uncoordinated;
    }
  }

  private async rejectAdmission(run: MotionJobLeaseRun, pending: MotionJobLeaseRecord, retainPending: boolean): Promise<MotionJobLeaseRun | null> {
    if (!retainPending) {
      await this.runs.release(run);
      return run;
    }
    try {
      // Claims and heartbeats share the run's write queue. Restore the waiting snapshot
      // directly because verification may have missed a temporarily unreadable record.
      return await this.runs.writeAdmission(run, pending) ? run : null;
    } catch (error) {
      await this.runs.release(run).catch(() => {});
      throw error;
    }
  }

  /** Refresh a held lease so other processes do not reap it as abandoned. */
  async heartbeat(run: MotionJobLeaseRun | string): Promise<void> {
    if (this.degraded) return;
    try {
      // Serialize with promotion so a heartbeat cannot restore an older admission state.
      await this.runs.serialize(run, async () => {
        const record = typeof run === "string"
          ? await this.readLegacyLease(run)
          : await this.readRunLease(run);
        if (!record) return;
        record.heartbeatAtMs = this.now();
        await writeMotionJobLeaseJsonAtomic(
          typeof run === "string" ? this.runs.legacyRecordPath(run) : this.runs.recordPath(run),
          record,
          this.pid
        );
      });
    } catch {
      // A failed heartbeat is survivable: the lease ages out and other processes proceed.
    }
  }

  /** Release only the named run, or a matching flat lease for legacy callers. */
  async release(run: MotionJobLeaseRun | string): Promise<void> {
    if (this.degraded) return;
    try {
      if (typeof run === "string") {
        const existing = await this.readLegacyLease(run);
        if (!existing || existing.jobId !== run) return;
        await rm(this.runs.legacyRecordPath(run), { force: true });
        return;
      }
      const existing = await this.readRunLease(run);
      if (!existing || existing.jobId !== run.jobId || existing.runNonce !== run.runNonce) return;
      // Removing the directory prevents in-flight heartbeats from republishing the run.
      await this.runs.release(run);
    } catch {
      // Leaving the file behind is survivable: it ages out via the staleness rule.
    }
  }

  async readLiveLeases(): Promise<MotionJobLeaseRecord[]> {
    return await this.scanLeases();
  }

  private async scanLeases(preserveRun?: MotionJobLeaseRun): Promise<MotionJobLeaseRecord[]> {
    const cutoff = this.now() - LEASE_STALE_AFTER_MS;
    return this.runs.readLive(
      (path) => readMotionJobLeaseRecordSettling(path, UNATTRIBUTED_CALLER_ID),
      (record) => record.heartbeatAtMs < cutoff || !this.isProcessAlive(record.pid),
      preserveRun
    );
  }

  async readVisibleLeases(input: { callerId: string; scope?: "own" | "all" }): Promise<MotionJobLeaseRecord[]> {
    return visibleMotionJobLeases(await this.readLiveLeases(), input);
  }

  async readVisibleLease(input: { jobId: string; callerId: string; scope?: "own" | "all" }): Promise<
    { ok: true; lease: MotionJobLeaseRecord } | { ok: false; code: "job_unknown" | "job_not_visible" }
  > {
    return visibleMotionJobLease(await this.readLiveLeases(), input);
  }

  private async readRunLease(run: MotionJobLeaseRun): Promise<MotionJobLeaseRecord | null> {
    if (!isMotionJobLeaseRunNonce(run.runNonce)) return null;
    await this.runs.assertCurrent();
    const record = await readMotionJobLeaseRecord(this.runs.recordPath(run), UNATTRIBUTED_CALLER_ID);
    return record?.jobId === run.jobId && record.runNonce === run.runNonce ? record : null;
  }

  /** Old callers with only a job id can touch old flat records, never a nonce-protected run. */
  private async readLegacyLease(jobId: string): Promise<MotionJobLeaseRecord | null> {
    await this.runs.assertCurrent();
    const record = await readMotionJobLeaseRecord(this.runs.legacyRecordPath(jobId), UNATTRIBUTED_CALLER_ID);
    return record?.jobId === jobId && record.runNonce === undefined ? record : null;
  }
}

export function motionCallerId(actor: { callerId?: string; transport?: string; label?: string } | undefined): string {
  const explicit = actor?.callerId?.trim();
  if (explicit) return explicit;
  const transport = actor?.transport?.trim();
  const label = actor?.label?.trim();
  if (transport && label) return `${transport}:${label}`;
  if (label) return label;
  if (transport) return transport;
  return UNATTRIBUTED_CALLER_ID;
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

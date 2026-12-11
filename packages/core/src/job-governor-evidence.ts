import type { LocalMotionJobEvidence } from "./job-governor";
import type { MotionJobLeaseDirectory } from "./job-lease";
import type { MotionJobRegistry } from "./job-registry";
import type { LocalMotionJobPolicy } from "./local-motion-job-policy";
import type { LocalMotionRuntimeSandboxEvidence } from "./runtime-sandbox-evidence";

const MIB = 1024 * 1024;

/** Expensive local execution families governed by one workstation-wide policy. */
export type LocalMotionJobLane = "ffmpeg" | "browser" | "gpu" | "native" | "batch" | "connector" | "agent" | "analysis" | "quality" | "other";

export interface LocalMotionJobRequest {
  lane: LocalMotionJobLane;
  operation: string;
  scratchRoot: string;
  signal?: AbortSignal;
  /** Trusted host overrides only; untrusted packages never supply resource policy. */
  policy?: Partial<Omit<LocalMotionJobPolicy, "maxConcurrentJobs" | "maxQueueDepth">>;
  /**
   * Stable owner identity for this work, used for visibility (never for scheduling).
   *
   * Scheduling stays global — this job competes for the machine-wide cap regardless of owner —
   * while who may later see the job is decided by this value.
   */
  callerId?: string;
  /**
   * The id this job will be known by, chosen by the caller.
   *
   * This is Motion's answer to "how does a host learn the job id before the work finishes": it
   * supplies the id itself, so it holds the handle before the process even starts — earlier than
   * any asynchronous handoff could deliver one. Omit it and Motion mints a timestamped id, which
   * the caller receives with the result.
   *
   * The same value addresses the live lease, the resource evidence and the terminal record. They
   * were three different values previously; an id returned after execution could not be used
   * to look anything up.
   */
  jobId?: string;
}

/** Trusted host evidence for how a spawned worker tree is terminated and bounded. */
export interface LocalMotionProcessContainmentEvidence {
  schema: "shellx-motion/process-containment@1";
  mode: "windows-job-object" | "windows-taskkill-fallback" | "unix-process-group" | "cooperative-browser-session" | "direct-child";
  status: "enforced" | "fallback" | "unavailable";
  killTree: boolean;
  memoryLimit: "job-commit" | "rss-monitor" | "none";
  maxJobMemoryBytes?: number;
  maxActiveProcesses?: number;
  launcher?: {
    kind: "powershell-csharp";
    sha256: string;
  };
  reasonCode?: "native_helper_missing" | "native_setup_failed" | "worker_process_unavailable" | "unsupported_platform";
}

export interface LocalMotionJobContext {
  readonly jobId: string;
  readonly signal: AbortSignal;
  /** Canonical host-admitted scratch root for trusted worker control files. */
  readonly scratchRoot: string;
  /** Register a spawned process. RSS includes descendants where the platform exposes them. */
  watchProcess(pid: number): void;
  /** Record the actual process-tree containment selected by the trusted renderer/worker host. */
  reportProcessContainment(evidence: LocalMotionProcessContainmentEvidence): void;
  /** Record whether a runtime's own sandbox was requested or explicitly disabled. */
  reportSandbox(evidence: LocalMotionRuntimeSandboxEvidence): void;
}

export interface LocalMotionJobExecution<T> {
  value: T;
  evidence: LocalMotionJobEvidence;
}

export type LocalMotionJobErrorCode =
  | "job_queue_full"
  | "job_queue_timeout"
  | "job_cancelled"
  | "job_deadline_exceeded"
  | "job_rss_limit_exceeded"
  | "job_rss_inspection_failed"
  | "job_process_containment_unavailable"
  | "job_scratch_path_unsafe"
  | "job_scratch_budget_failed"
  | "job_input_budget_exceeded";

/** Typed failure used by render/SDK surfaces without exposing local scratch paths. */
export class LocalMotionJobError extends Error {
  constructor(
    readonly code: LocalMotionJobErrorCode,
    message: string,
    readonly evidence?: LocalMotionJobEvidence
  ) {
    super(message);
    this.name = "LocalMotionJobError";
    Object.setPrototypeOf(this, LocalMotionJobError.prototype);
  }
}

export interface LocalMotionJobGovernorServices {
  now?: () => number;
  prepareScratchRoot?: (scratchRoot: string) => Promise<string>;
  freeScratchBytes?: (scratchRoot: string) => Promise<number>;
  processTreeRssBytes?: (pid: number) => Promise<number>;
  /**
   * Cross-process admission. Omit for the default per-user lease directory; pass `null` to
   * deliberately run process-local only (single-process embedders and most tests).
   */
  leases?: MotionJobLeaseDirectory | null;
  /**
   * Accepted and ignored.
   *
   * Terminal records describe what a *host* asked for; the governor admits the resource operations
   * Motion performs to satisfy that, which is a different unit — one render is six of them. See
   * `MotionHostJob` in host-job.ts. Kept in the type so an embedder that passes it does not break.
   *
   * @deprecated Pass nothing; record host jobs through MotionHostJob instead.
   */
  records?: MotionJobRegistry | null;
}

export interface MutableEvidence {
  jobId: string;
  lane: LocalMotionJobLane;
  operation: string;
  policy: LocalMotionJobPolicy;
  queuedAtMs: number;
  startedAtMs: number;
  freeBytesAtStart: number;
  peakProcessTreeRssBytes: number;
  watchedProcessCount: number;
  rssScope: LocalMotionJobEvidence["rssScope"];
  processContainment?: LocalMotionProcessContainmentEvidence;
  sandbox?: LocalMotionRuntimeSandboxEvidence;
}

export function validateProcessContainmentEvidence(evidence: LocalMotionProcessContainmentEvidence): LocalMotionProcessContainmentEvidence {
  if (evidence.schema !== "shellx-motion/process-containment@1") {
    throw new Error("Motion process containment evidence schema is invalid.");
  }
  const modes = new Set<LocalMotionProcessContainmentEvidence["mode"]>([
    "windows-job-object", "windows-taskkill-fallback", "unix-process-group", "cooperative-browser-session", "direct-child"
  ]);
  const statuses = new Set<LocalMotionProcessContainmentEvidence["status"]>(["enforced", "fallback", "unavailable"]);
  const memoryLimits = new Set<LocalMotionProcessContainmentEvidence["memoryLimit"]>(["job-commit", "rss-monitor", "none"]);
  if (!modes.has(evidence.mode) || !statuses.has(evidence.status) || !memoryLimits.has(evidence.memoryLimit)) {
    throw new Error("Motion process containment evidence contains an unsupported mode or status.");
  }
  if (evidence.mode === "windows-job-object" && (
    evidence.status !== "enforced"
    || evidence.killTree !== true
    || evidence.memoryLimit !== "job-commit"
    || evidence.maxJobMemoryBytes === undefined
    || evidence.maxActiveProcesses === undefined
    || evidence.launcher === undefined
    || evidence.reasonCode !== undefined
  )) {
    throw new Error("Windows Job Object evidence must report enforced tree kill, native limits, and launcher identity.");
  }
  if (evidence.mode === "windows-taskkill-fallback" && (
    evidence.status !== "fallback"
    || evidence.killTree !== true
    || evidence.memoryLimit !== "rss-monitor"
    || !["native_helper_missing", "native_setup_failed"].includes(evidence.reasonCode ?? "")
  )) {
    throw new Error("Windows taskkill evidence must report a reasoned tree-kill fallback with RSS monitoring.");
  }
  if (evidence.mode === "unix-process-group" && (
    evidence.status !== "enforced"
    || evidence.killTree !== true
    || evidence.memoryLimit !== "rss-monitor"
    || evidence.reasonCode !== undefined
    || evidence.launcher !== undefined
  )) {
    throw new Error("Unix process-group evidence must report enforced tree kill with RSS monitoring.");
  }
  if (evidence.mode === "cooperative-browser-session" && (
    evidence.status !== "fallback"
    || evidence.killTree !== false
    || evidence.memoryLimit !== "rss-monitor"
    || evidence.reasonCode !== "worker_process_unavailable"
    || evidence.launcher !== undefined
  )) {
    throw new Error("Cooperative browser evidence must report PID-unavailable fallback close with RSS monitoring.");
  }
  if (evidence.mode === "direct-child" && (
    evidence.status !== "unavailable"
    || evidence.killTree !== false
    || evidence.memoryLimit !== "none"
    || evidence.reasonCode === undefined
  )) {
    throw new Error("Direct-child evidence must report unavailable tree containment with a reason.");
  }
  if (evidence.maxJobMemoryBytes !== undefined && (!Number.isSafeInteger(evidence.maxJobMemoryBytes) || evidence.maxJobMemoryBytes < 64 * MIB)) {
    throw new Error("Motion process containment memory limit is invalid.");
  }
  if (evidence.maxActiveProcesses !== undefined && (!Number.isSafeInteger(evidence.maxActiveProcesses) || evidence.maxActiveProcesses < 1 || evidence.maxActiveProcesses > 65_536)) {
    throw new Error("Motion process containment active-process limit is invalid.");
  }
  if (evidence.launcher && (evidence.launcher.kind !== "powershell-csharp" || !/^[a-f0-9]{64}$/.test(evidence.launcher.sha256))) {
    throw new Error("Motion process containment launcher identity is invalid.");
  }
  if (evidence.mode !== "windows-job-object" && (evidence.maxJobMemoryBytes !== undefined || evidence.maxActiveProcesses !== undefined)) {
    throw new Error("Only Windows Job Object evidence may report native Job Object limits.");
  }
  return {
    ...evidence,
    ...(evidence.launcher ? { launcher: { ...evidence.launcher } } : {}),
  };
}

export function evidenceState(error: unknown): LocalMotionJobEvidence["state"] {
  if (!(error instanceof LocalMotionJobError)) return "failed";
  if (error.code === "job_cancelled") return "cancelled";
  if (error.code === "job_queue_timeout") return "queue_timeout";
  if (error.code === "job_deadline_exceeded") return "deadline_exceeded";
  if (error.code === "job_rss_limit_exceeded") return "rss_limit_exceeded";
  if (error.code === "job_rss_inspection_failed") return "failed";
  if (error.code === "job_scratch_path_unsafe") return "scratch_path_unsafe";
  if (error.code === "job_scratch_budget_failed") return "scratch_budget_failed";
  if (error.code === "job_input_budget_exceeded") return "input_budget_exceeded";
  return "failed";
}

export function finalizeEvidence(mutable: MutableEvidence, state: LocalMotionJobEvidence["state"], finishedAtMs: number): LocalMotionJobEvidence {
  return {
    schema: "shellx-motion/local-job-resources@1",
    jobId: mutable.jobId,
    lane: mutable.lane,
    operation: mutable.operation,
    state,
    queueWaitMs: Math.max(0, mutable.startedAtMs - mutable.queuedAtMs),
    durationMs: Math.max(0, finishedAtMs - mutable.startedAtMs),
    policy: { ...mutable.policy },
    scratch: {
      pathSafety: "canonical-no-symlink",
      freeBytesAtStart: mutable.freeBytesAtStart,
      reservedBytes: mutable.policy.scratchReservationBytes,
      minFreeBytes: mutable.policy.minFreeScratchBytes,
    },
    peakProcessTreeRssBytes: mutable.peakProcessTreeRssBytes,
    watchedProcessCount: mutable.watchedProcessCount,
    rssScope: mutable.rssScope,
    ...(mutable.processContainment ? { processContainment: { ...mutable.processContainment } } : {}),
    ...(mutable.sandbox ? { sandbox: { ...mutable.sandbox } } : {}),
  };
}

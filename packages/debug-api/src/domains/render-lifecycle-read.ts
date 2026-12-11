/** Read-only render status and queue views behind one receipt-derived capability. */
import type { MotionDebugCommand, MotionDebugResult } from "../command-registry.js";
import { stringArg } from "./args.js";

interface StatusJob { status?: unknown; state?: unknown; warnings?: string[] }

interface RenderLifecycleSnapshot {
  statusJobs: StatusJob[];
  stateCounts: unknown;
}

export interface RenderLifecycleReadServices {
  receiptsRoot?: string;
  /** Host-authenticated logical caller; never derived from command input. */
  lifecycleCallerId?: string;
  /** Host-operator grant for the same exceptional all-owner view as motion.job.*. */
  lifecycleCrossCallerScopeGranted?: boolean;
  readRenderLifecycleState?: (receiptsRoot?: string) => Promise<RenderLifecycleSnapshot>;
}

export async function dispatchRenderLifecycleReadCommand(
  command: MotionDebugCommand,
  args: unknown,
  services: RenderLifecycleReadServices
): Promise<MotionDebugResult | null> {
  if (command !== "motion.render.status" && command !== "motion.render.queue") return null;
  if (!services.readRenderLifecycleState) return capabilityUnavailable("Render lifecycle receipt reading is unavailable.");
  if (!services.lifecycleCallerId?.trim()) {
    return ownerPrincipalUnavailable();
  }
  const receiptsRoot = stringArg(args, "receiptsRoot") ?? services.receiptsRoot;
  const snapshot = await services.readRenderLifecycleState(receiptsRoot);
  return command === "motion.render.status"
    ? statusResult(receiptsRoot, snapshot)
    : queueResult(receiptsRoot, snapshot);
}

function statusResult(receiptsRoot: string | undefined, snapshot: RenderLifecycleSnapshot): MotionDebugResult {
  const failedCount = snapshot.statusJobs.filter((job) => job.status === "failed").length;
  return {
    ok: true,
    visibleState: { panel: "render", jobCount: snapshot.statusJobs.length, failedCount, stateCounts: snapshot.stateCounts },
    result: {
      ok: true, ...(receiptsRoot ? { receiptsRoot } : {}), jobCount: snapshot.statusJobs.length,
      failedCount, stateCounts: snapshot.stateCounts, jobs: snapshot.statusJobs
    },
    warnings: snapshot.statusJobs.flatMap((job) => job.warnings ?? [])
  };
}

function queueResult(receiptsRoot: string | undefined, snapshot: RenderLifecycleSnapshot): MotionDebugResult {
  // Keep the response fields for existing clients. The coordinator owns live job controls.
  const jobs = snapshot.statusJobs.map((job) => ({ ...job, availableActions: [] }));
  const actionableCount = 0;
  const failedCount = jobs.filter((job) => job.state === "failed").length;
  return {
    ok: true,
    visibleState: {
      panel: "render", operation: "render.queue", jobCount: jobs.length,
      actionableCount, failedCount, stateCounts: snapshot.stateCounts
    },
    result: {
      ok: true, ...(receiptsRoot ? { receiptsRoot } : {}), jobCount: jobs.length,
      actionableCount, failedCount, stateCounts: snapshot.stateCounts, jobs
    },
    warnings: jobs.flatMap((job) => job.warnings ?? [])
  };
}

function capabilityUnavailable(message: string): MotionDebugResult {
  return { ok: false, error: { code: "capability_unavailable", message, suggestedAction: "Configure the required host capability and retry." }, warnings: [] };
}

function ownerPrincipalUnavailable(): MotionDebugResult {
  return {
    ok: false,
    error: {
      code: "capability_unavailable",
      message: "Render lifecycle access requires a server-authenticated owner principal.",
      suggestedAction: "Ask the host operator to use an authenticated Motion transport or configure a trusted in-process caller identity."
    },
    warnings: []
  };
}

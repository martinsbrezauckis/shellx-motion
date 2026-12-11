import { createTrustedWorkspaceAnchor, withTrustedWorkspaceAnchor } from "@shellx-motion/core/internal/trusted-host-workspace";

/**
 * Run `operation` the way a real host runs a render.
 *
 * A POSIX host scopes a trusted workspace anchor over the root it selected, and Motion then admits
 * output beneath that anchor. Windows has no anchors: Core refuses to create one ("available only
 * to POSIX hosts") and a Windows host always admits an output route through the full DACL route
 * from the drive root. The Windows test run keeps TEMP and the checkout private (see
 * scripts/public/vitest-setup-job-stores.ts), so there the plain operation is the production path.
 */
export async function withTestWorkspace<T>(root: string, operation: () => Promise<T> | T): Promise<T> {
  if (process.platform === "win32") return await operation();
  return await withTrustedWorkspaceAnchor(await createTrustedWorkspaceAnchor(root), operation);
}

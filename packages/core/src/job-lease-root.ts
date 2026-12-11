/**
 * Where per-user Motion runtime state lives.
 *
 * Role: the one place that decides the parent of the job-lease directory and every other default
 * runtime store. Split from job-lease.ts, which re-exports both functions, so the admission
 * protocol and the path policy can each be read on their own.
 *
 * Dependencies: node:os and node:path only.
 */
import { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";

/**
 * Where per-user runtime state lives.
 *
 * Per-user rather than machine-wide on purpose: a shared location would need a permissions model
 * and is a security-boundary decision. `XDG_RUNTIME_DIR` is preferred because it is already
 * user-private and cleaned on logout; the fallbacks keep Windows and bare containers working.
 */
export function defaultMotionJobLeaseRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.SHELLX_MOTION_LEASE_ROOT?.trim();
  if (explicit) return explicit;
  return join(defaultMotionRuntimeRoot(env), "job-leases");
}

/** One verified per-user parent for every default Motion runtime store. */
export function defaultMotionRuntimeRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.SHELLX_MOTION_RUNTIME_ROOT?.trim();
  if (explicit) return explicit;
  const xdg = env.XDG_RUNTIME_DIR?.trim();
  if (xdg) return join(xdg, "shellx-motion");
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) return join(localAppData, "shellx-motion");
  // Namespaced by user and admitted as a private directory before any child store is used.
  return join(tmpdir(), `shellx-motion-${safeUserToken()}`);
}

function safeUserToken(): string {
  try {
    const info = userInfo();
    if (typeof info.uid === "number" && info.uid >= 0) return String(info.uid);
    if (info.username) return info.username.replace(/[^a-z0-9_-]+/gi, "-");
  } catch {
    // userInfo throws on some restricted containers; fall through to the home-path token.
  }
  return homedir().replace(/[^a-z0-9_-]+/gi, "-").slice(-32) || "shared";
}

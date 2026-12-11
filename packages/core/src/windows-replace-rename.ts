import { rename as renameFile } from "node:fs/promises";
import { platform as hostPlatform } from "node:process";
import { setTimeout as delay } from "node:timers/promises";

const REPLACE_DELAYS_MS = [10, 20, 40, 80, 160, 320] as const;

export function isRetryableWindowsSharingError(error: unknown, platform = hostPlatform): boolean {
  if (platform !== "win32") return false;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/**
 * Windows can refuse to replace a file while a peer has it open. Wait at most 630 ms in backoff
 * so a brief read can finish and a genuine filesystem failure still reaches the caller.
 * POSIX permits replacing an open file, so a permission error there must fail immediately.
 */
export async function renameWithWindowsReplaceRetry(
  source: string,
  target: string,
  { platform = hostPlatform, rename = renameFile, sleep = delay }: {
    platform?: NodeJS.Platform;
    rename?: typeof renameFile;
    sleep?: (ms: number) => Promise<void>;
  } = {}
): Promise<void> {
  try {
    await rename(source, target);
  } catch (originalError) {
    if (!isRetryableWindowsSharingError(originalError, platform)) throw originalError;
    for (const ms of REPLACE_DELAYS_MS) {
      await sleep(ms);
      try {
        await rename(source, target);
        return;
      } catch (error) {
        if (!isRetryableWindowsSharingError(error, platform)) throw originalError;
      }
    }
    throw originalError;
  }
}

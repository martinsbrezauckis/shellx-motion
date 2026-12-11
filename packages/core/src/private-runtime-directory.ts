import { setTimeout as delay } from "node:timers/promises";
import { OutputDirectoryReservation } from "./output-path-topology";

/** Attempts at first-use admission, and the first backoff (doubled each time): about 0.4 s in all. */
const FIRST_USE_ADMISSION_ATTEMPTS = 5;
const FIRST_USE_ADMISSION_BACKOFF_MS = 25;

/**
 * Lazily create and retain one owner-private runtime directory.
 *
 * Runtime stores are best-effort at their callers, but a usable store must never silently adopt a
 * symlink, an unrelated owner, or group/world-writable precreated state. The retained reservation
 * also detects replacement between later lease, record, and event operations.
 */
export class PrivateMotionRuntimeDirectory {
  private authority: Promise<OutputDirectoryReservation> | undefined;

  constructor(readonly path: string) {}

  async assertCurrent(): Promise<void> {
    const authority = await (this.authority ??= this.admit());
    await authority.assertCurrent();
  }

  /**
   * First-use admission, run a second time if the first is refused.
   *
   * Every Motion process of the user shares these roots, and on first use several of them can find
   * a root missing at the same instant. Each then creates it; one mkdir wins and the others are
   * refused (EEXIST, or an identity that changed after they observed it missing) although the root
   * the winner made is exactly as private as one they would have adopted a moment later. That
   * refusal used to be cached here, so the loser's store degraded for the life of the process.
   *
   * The second attempt is the same admission with the same options and adds no exception: what is
   * there now is adopted only if it passes every private-directory check on its own, as it would for
   * a process that started after the winner. A root that is genuinely unsafe is refused again, and
   * that refusal is cached as before.
   *
   * One immediate retry was not enough on Windows: with the DACL query answered by a warm helper in
   * about 2 ms, the loser can re-check while the winner is still inside its own creation sequence,
   * and one process in six then degraded (a Windows 11 test host, 2026-12-11). So the identical
   * check runs up to FIRST_USE_ADMISSION_ATTEMPTS times with a short doubling backoff, bounded at
   * about 0.4 s, and only then is the refusal returned and cached. Every attempt is the full
   * admission; none relaxes it.
   */
  private async admit(): Promise<OutputDirectoryReservation> {
    let refusal: unknown;
    for (let attempt = 0; attempt < FIRST_USE_ADMISSION_ATTEMPTS; attempt += 1) {
      if (attempt > 0) await delay(FIRST_USE_ADMISSION_BACKOFF_MS * 2 ** (attempt - 1));
      try {
        return await this.acquire();
      } catch (error) {
        refusal = error;
      }
    }
    throw refusal;
  }

  private async acquire(): Promise<OutputDirectoryReservation> {
    return await OutputDirectoryReservation.acquire(this.path, { allowExistingContents: true, requirePrivate: true });
  }
}

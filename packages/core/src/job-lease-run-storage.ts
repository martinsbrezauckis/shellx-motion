/** Each nonce has its own directory so a late heartbeat cannot recreate or overwrite a run. */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { motionJobFileKey } from "./job-id-file";
import type { MotionJobLeaseRecord } from "./job-lease-types";
import { isMotionJobFrameLane } from "./job-frame-lane";
import { sha256 } from "./lifecycle-envelope-validation";
import { PrivateMotionRuntimeDirectory } from "./private-runtime-directory";
import { isRetryableWindowsSharingError, renameWithWindowsReplaceRetry } from "./windows-replace-rename";

/** Opaque identity of one live lease run, never exposed by the caller-facing job-status contract. */
export interface MotionJobLeaseRun {
  jobId: string;
  runNonce: string;
}

/** Mint a new filesystem-safe capability for one lease lifecycle. */
export function mintMotionJobLeaseRun(jobId: string): MotionJobLeaseRun {
  return { jobId, runNonce: randomUUID() };
}

/** Reject malformed identities before they can be made part of a filesystem path. */
export function isMotionJobLeaseRunNonce(value: string): boolean {
  return /^[a-f0-9-]{8,128}$/i.test(value);
}

/** Final deterministic tie-breaker when two callers chose the same public job id and timestamp. */
export function compareMotionJobLeaseRunNonce(left: string | undefined, right: string | undefined): number {
  const leftValue = left ?? "";
  const rightValue = right ?? "";
  return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
}

/** Writers and enumeration share one canonical entry name per run or flat legacy record. */
function motionJobLeaseEntryName(jobId: string, runNonce: string | undefined): string {
  const key = motionJobFileKey(jobId);
  return runNonce === undefined ? `${key}.lease.json` : `${key}--${runNonce}.lease`;
}

/** Write one record atomically without colliding with overlapping heartbeats from the same pid. */
export async function writeMotionJobLeaseJsonAtomic(path: string, value: unknown, pid: number): Promise<void> {
  const temporary = `${path}.${pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await renameWithWindowsReplaceRetry(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/** A written record is a few hundred bytes; anything far larger was not written by a lease. */
export const MAX_MOTION_JOB_LEASE_RECORD_BYTES = 64 * 1024;

/**
 * Require a regular file at both lstat and fstat. Where supported, avoid final links and FIFO
 * waits at open. Compare bigint device and file IDs to detect a swap, including on Windows
 * where these flags are unavailable and NTFS IDs can exceed number precision.
 */
const LEASE_RECORD_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

// Re-read after an identity mismatch: an atomic heartbeat may have replaced a genuine lease.
const LEASE_RECORD_READ_ATTEMPTS = 3;
const WINDOWS_SHARING_READ_DELAY_MS = 5;
const LEASE_RECORD_REPLACED = Symbol("lease record replaced between lstat and open");

/** Every attempt saw replacement or sharing contention. Leave the record for the next scan. */
export const LEASE_RECORD_UNSETTLED = Symbol("lease record kept changing while it was read");
const LEASE_RECORD_SHARING_BUSY = Symbol("Windows sharing contention prevented a read");
type SettledLeaseRead = MotionJobLeaseRecord | null | typeof LEASE_RECORD_UNSETTLED;

/** Read one lease only after its persisted shape passes the storage boundary checks. */
export async function readMotionJobLeaseRecord(path: string, unattributedCallerId: string): Promise<MotionJobLeaseRecord | null> {
  const record = await readMotionJobLeaseRecordSettling(path, unattributedCallerId);
  return record === LEASE_RECORD_UNSETTLED ? null : record;
}

/** As {@link readMotionJobLeaseRecord}, but preserves why an unreadable record should be kept. */
export async function readMotionJobLeaseRecordSettling(path: string, unattributedCallerId: string): Promise<SettledLeaseRead> {
  for (let remaining = LEASE_RECORD_READ_ATTEMPTS; remaining > 0; remaining -= 1) {
    const record = await readMotionJobLeaseRecordOnce(path, unattributedCallerId);
    if (record === LEASE_RECORD_SHARING_BUSY) {
      if (remaining > 1) await delay(WINDOWS_SHARING_READ_DELAY_MS);
    } else if (record !== LEASE_RECORD_REPLACED) {
      return record;
    }
  }
  return LEASE_RECORD_UNSETTLED;
}

async function readMotionJobLeaseRecordOnce(
  path: string,
  unattributedCallerId: string
): Promise<MotionJobLeaseRecord | null | typeof LEASE_RECORD_REPLACED | typeof LEASE_RECORD_SHARING_BUSY> {
  let handle: FileHandle | undefined;
  try {
    const named = await lstat(path, { bigint: true });
    if (!named.isFile()) return null;
    handle = await open(path, LEASE_RECORD_OPEN_FLAGS);
    const facts = await handle.stat({ bigint: true });
    if (!facts.isFile() || facts.size > BigInt(MAX_MOTION_JOB_LEASE_RECORD_BYTES)) return null;
    if (facts.dev !== named.dev || facts.ino !== named.ino) return LEASE_RECORD_REPLACED;
    const text = await readBoundedUtf8(handle, MAX_MOTION_JOB_LEASE_RECORD_BYTES);
    return text === null ? null : parseMotionJobLeaseRecord(JSON.parse(text), unattributedCallerId);
  } catch (error) {
    // Windows may refuse a read while a peer replaces the file. Retry before treating it as unreadable.
    return isRetryableWindowsSharingError(error) ? LEASE_RECORD_SHARING_BUSY : null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Read to end of file, or null once more than `limit` bytes arrive (the file grew after fstat). */
async function readBoundedUtf8(handle: FileHandle, limit: number): Promise<string | null> {
  const buffer = Buffer.alloc(limit + 1);
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
    if (bytesRead === 0) break;
    filled += bytesRead;
  }
  return filled > limit ? null : buffer.subarray(0, filled).toString("utf8");
}

/** Shared parser for bounded no-follow inspectors; callers retain their own file authority. */
export function parseMotionJobLeaseRecord(parsed: unknown, unattributedCallerId: string): MotionJobLeaseRecord | null {
  try {
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const schema = ownValue(parsed, "schema");
    const jobId = jobIdValue(ownValue(parsed, "jobId"));
    const pid = positiveSafeInteger(ownValue(parsed, "pid"));
    const lane = boundedString(ownValue(parsed, "lane"), 128);
    const frameLane = ownValue(parsed, "frameLane");
    const operation = boundedString(ownValue(parsed, "operation"), 256);
    const rawPlanFingerprint = ownValue(parsed, "planFingerprint");
    const caller = ownValue(parsed, "callerId");
    const visibility = ownValue(parsed, "visibility");
    const startedAtMs = nonNegativeSafeInteger(ownValue(parsed, "startedAtMs"));
    const admittedAtMs = ownValue(parsed, "admittedAtMs");
    const heartbeatAtMs = nonNegativeSafeInteger(ownValue(parsed, "heartbeatAtMs"));
    const admitted = ownValue(parsed, "admitted");
    const runNonce = ownValue(parsed, "runNonce");
    const cancellation = ownValue(parsed, "cancelRequested");
    if (schema !== "shellx-motion/job-lease@1") return null;
    if (jobId === null || pid === null || lane === null || operation === null) return null;
    if (frameLane !== undefined && !isMotionJobFrameLane(frameLane)) return null;
    const callerId = caller === undefined ? unattributedCallerId : boundedString(caller, 256);
    if (callerId === null) return null;
    if (visibility !== undefined && visibility !== "host" && visibility !== "internal") return null;
    if (startedAtMs === null || heartbeatAtMs === null) return null;
    const admittedAt = admittedAtMs === undefined ? undefined : nonNegativeSafeInteger(admittedAtMs);
    if (admittedAt === null) return null;
    if (typeof admitted !== "boolean") return null;
    if ((admittedAt === undefined) === admitted) return null;
    if (runNonce !== undefined && (typeof runNonce !== "string" || !isMotionJobLeaseRunNonce(runNonce))) return null;
    let planFingerprint: string | undefined;
    if (rawPlanFingerprint !== undefined) {
      try {
        planFingerprint = sha256(rawPlanFingerprint, "Job lease planFingerprint");
      } catch {
        return null;
      }
    }
    let cancelRequested: MotionJobLeaseRecord["cancelRequested"];
    if (cancellation !== undefined) {
      if (cancellation === null || typeof cancellation !== "object" || Array.isArray(cancellation)) return null;
      const requestedBy = boundedString(ownValue(cancellation, "requestedBy"), 256);
      const requestedAtMs = nonNegativeSafeInteger(ownValue(cancellation, "requestedAtMs"));
      const reason = ownValue(cancellation, "reason");
      if (requestedBy === null || requestedAtMs === null) return null;
      const boundedReason = reason === undefined ? undefined : boundedString(reason, 4_096);
      if (boundedReason === null) return null;
      cancelRequested = { requestedBy, requestedAtMs, ...(boundedReason === undefined ? {} : { reason: boundedReason }) };
    }
    // Records from before owner attribution remain live work, but never become visible to everyone.
    return {
      schema,
      jobId,
      ...(runNonce === undefined ? {} : { runNonce }),
      pid,
      lane,
      ...(frameLane === undefined ? {} : { frameLane }),
      operation,
      ...(planFingerprint === undefined ? {} : { planFingerprint }),
      callerId,
      ...(visibility === undefined ? {} : { visibility }),
      startedAtMs,
      ...(admittedAt === undefined ? {} : { admittedAtMs: admittedAt }),
      heartbeatAtMs,
      ...(cancelRequested === undefined ? {} : { cancelRequested }),
      admitted
    };
  } catch {
    return null;
  }
}

function ownValue(value: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(value, key)?.value;
}

function boundedString(value: unknown, maxLength: number): string | null {
  return typeof value === "string" && value.length >= 1 && value.length <= maxLength ? value : null;
}

function jobIdValue(value: unknown): string | null {
  const jobId = boundedString(value, 128);
  return jobId !== null && /^[a-z0-9._:-]+$/i.test(jobId) ? jobId : null;
}

function nonNegativeSafeInteger(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function positiveSafeInteger(value: unknown): number | null {
  const integer = nonNegativeSafeInteger(value);
  return integer !== null && integer > 0 ? integer : null;
}

const pendingRunWrites = new Map<string, Promise<void>>();

/** Filesystem layout and publication operations for nonce-protected modern lease runs. */
export class MotionJobLeaseRunStorage {
  private readonly runtime: PrivateMotionRuntimeDirectory;
  private readonly pendingLegacyWrites = new Map<string, Promise<void>>();

  constructor(
    private readonly root: string,
    private readonly pid: number
  ) {
    this.runtime = new PrivateMotionRuntimeDirectory(root);
  }

  async assertCurrent(): Promise<void> {
    await this.runtime.assertCurrent();
  }

  /**
   * Serialize mutations of a run between directory instances in the owning process.
   * A task must not queue another task for the same run while it holds the queue.
   */
  async serialize<T>(run: MotionJobLeaseRun | string, task: () => Promise<T>): Promise<T> {
    const writes = typeof run === "string" ? this.pendingLegacyWrites : pendingRunWrites;
    const key = typeof run === "string" ? run : run.runNonce.toLowerCase();
    const result = (writes.get(key) ?? Promise.resolve()).then(task);
    // The queue tail must never reject, or one failed cycle would fail every later one.
    const tail = result.then(() => undefined, () => undefined);
    writes.set(key, tail);
    try {
      return await result;
    } finally {
      if (writes.get(key) === tail) writes.delete(key);
    }
  }

  recordPath(run: MotionJobLeaseRun): string {
    return join(this.directoryPath(run), "lease.json");
  }

  legacyRecordPath(jobId: string): string {
    return join(this.root, motionJobLeaseEntryName(jobId, undefined));
  }

  async publish(run: MotionJobLeaseRun, record: unknown): Promise<void> {
    await this.assertCurrent();
    const directory = this.directoryPath(run);
    const temporary = `${directory}.${this.pid}.${randomUUID()}.tmp`;
    try {
      await mkdir(temporary, { mode: 0o700 });
      await writeFile(join(temporary, "lease.json"), `${JSON.stringify(record)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      // Publish a complete directory in one rename so readers never see a half-created record.
      await rename(temporary, directory);
    } finally {
      await rm(temporary, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Return false when the run has vanished from a still-usable lease root. */
  async writeAdmission(run: MotionJobLeaseRun, record: MotionJobLeaseRecord): Promise<boolean> {
    await this.assertCurrent();
    const path = this.recordPath(run);
    try {
      await writeMotionJobLeaseJsonAtomic(path, record, this.pid);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
      // A missing temporary source can also cause ENOENT. Check the actual run.
      try {
        await lstat(path);
      } catch (lookupError) {
        if ((lookupError as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw lookupError;
        // If the root still coordinates other jobs, the caller can announce a fresh run.
        await this.assertCurrent();
        return false;
      }
      throw error;
    }
  }

  async release(run: MotionJobLeaseRun): Promise<void> {
    await this.assertCurrent();
    await rm(this.directoryPath(run), { recursive: true, force: true });
  }

  /**
   * Count only live records under canonical, non-link entries. Preserve live misnamed records
   * because an older writer may still use the name. Leave unsettled reads for a later scan.
   */
  async readLive(
    readRecord: (path: string) => Promise<SettledLeaseRead>,
    isAbandoned: (record: MotionJobLeaseRecord) => boolean,
    preserveRun?: MotionJobLeaseRun
  ): Promise<MotionJobLeaseRecord[]> {
    await this.assertCurrent();
    const entries = await readdir(this.root).catch(() => [] as string[]);
    const live: MotionJobLeaseRecord[] = [];
    for (const entry of entries) {
      const modern = entry.endsWith(".lease");
      if (!modern && !entry.endsWith(".lease.json")) continue;
      const path = join(this.root, entry);
      const facts = await lstat(path).catch(() => null);
      // Released or reaped by another process since the listing: nothing to count or remove.
      if (!facts) continue;
      const expectedKind = modern ? facts.isDirectory() : facts.isFile();
      const record = expectedKind ? await readRecord(modern ? join(path, "lease.json") : path) : null;
      if (record === LEASE_RECORD_UNSETTLED) continue;
      if (record && !isAbandoned(record)) {
        if (motionJobLeaseEntryName(record.jobId, record.runNonce) === entry) live.push(record);
        continue;
      }
      if (!preserveRun || path !== this.directoryPath(preserveRun)) {
        await rm(path, { recursive: facts.isDirectory(), force: true }).catch(() => {});
      }
    }
    return live;
  }

  private directoryPath(run: MotionJobLeaseRun): string {
    return join(this.root, motionJobLeaseEntryName(run.jobId, run.runNonce));
  }
}

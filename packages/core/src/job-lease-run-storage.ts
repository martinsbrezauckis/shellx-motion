/**
 * Run-scoped storage primitives for machine-wide job leases.
 *
 * A caller-facing job id can be reused, so the mutable lease needs a second, per-run identity.
 * Each nonce gets its own directory. Removing that directory is the no-recreate boundary: an old
 * heartbeat cannot write through a released parent or into a successor's differently named run.
 */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";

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

/**
 * The one lease-root entry name a record may live under: `<key>--<nonce>.lease` for a run directory,
 * `<key>.lease.json` for a flat record written before runs had nonces. Writers derive their paths
 * from it and enumeration counts a record only under it, so a second name for the same evidence (a
 * link, a copy, a renamed directory) can never make one holder count twice.
 */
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
 * The lease root is shared by every Motion process of the user, so an entry in it is untrusted until
 * read. The name must first be a regular file and not a symbolic link (lstat). The open then neither
 * follows a final symbolic link nor waits for a FIFO writer (O_NONBLOCK), the descriptor must be the
 * very file whose name was admitted (same device and file id), and at most the byte cap is read.
 * Without this a FIFO planted between promotion and the verification listing blocked `claim()`
 * forever while the heartbeat kept the promoted slot admitted.
 *
 * Windows defines neither flag, so there the open follows a link. The name admission refuses a link
 * that is already in place, and the identity comparison refuses one swapped in after it. Stats are
 * read as bigint because NTFS file ids are 64-bit and lose precision as numbers. The comparison
 * relies on lstat and fstat reporting the same device and file id for one file, as local POSIX
 * filesystems and NTFS do.
 */
const LEASE_RECORD_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/**
 * Reads of a record whose name and descriptor disagree before it is refused. Every honest update
 * replaces `lease.json` by an atomic rename, so a heartbeat landing between the lstat and the open
 * makes them disagree although both are genuine records. Refusing that read is not harmless:
 * enumeration removes an unreadable record, so it would delete a live holder's lease. A planted link
 * is refused on the re-read, at the lstat.
 */
const LEASE_RECORD_READ_ATTEMPTS = 3;
const LEASE_RECORD_REPLACED = Symbol("lease record replaced between lstat and open");

/** Every attempt saw a concurrent update or sharing error. Leave the record for the next scan. */
export const LEASE_RECORD_UNSETTLED = Symbol("lease record kept changing while it was read");

/** Read one lease only after its persisted shape passes the storage boundary checks. */
export async function readMotionJobLeaseRecord(path: string, unattributedCallerId: string): Promise<MotionJobLeaseRecord | null> {
  const record = await readMotionJobLeaseRecordSettling(path, unattributedCallerId);
  return record === LEASE_RECORD_UNSETTLED ? null : record;
}

/** As {@link readMotionJobLeaseRecord}, but reports a record that never held still as unsettled. */
export async function readMotionJobLeaseRecordSettling(path: string, unattributedCallerId: string): Promise<MotionJobLeaseRecord | null | typeof LEASE_RECORD_UNSETTLED> {
  for (let attempt = 0; attempt < LEASE_RECORD_READ_ATTEMPTS; attempt += 1) {
    const record = await readMotionJobLeaseRecordOnce(path, unattributedCallerId);
    if (record !== LEASE_RECORD_REPLACED) return record;
  }
  return LEASE_RECORD_UNSETTLED;
}

async function readMotionJobLeaseRecordOnce(
  path: string,
  unattributedCallerId: string
): Promise<MotionJobLeaseRecord | null | typeof LEASE_RECORD_REPLACED> {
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
    return isRetryableWindowsSharingError(error) ? LEASE_RECORD_REPLACED : null;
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

/** Filesystem layout and publication operations for nonce-protected modern lease runs. */
export class MotionJobLeaseRunStorage {
  private readonly runtime: PrivateMotionRuntimeDirectory;
  /** Tail of each run's queue of read-modify-write cycles; an entry exists only while one is queued. */
  private readonly pendingWrites = new Map<string, Promise<void>>();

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
   * Run one read-modify-write cycle of a lease record with no other cycle on the same run interleaved.
   *
   * Each cycle reads a record, changes one field and renames the whole file back, so two overlapping
   * cycles lose the earlier update: a heartbeat that read "pending" and wrote after the run was
   * promoted turned a holder back into a waiter, which lets another process take the same slot.
   * Only the owning process writes a run's record, so serialising within this storage instance is
   * sufficient. A task must not call `serialize` for the same run again.
   */
  async serialize<T>(run: MotionJobLeaseRun | string, task: () => Promise<T>): Promise<T> {
    const key = typeof run === "string" ? `legacy\0${run}` : `${run.jobId}\0${run.runNonce}`;
    const result = (this.pendingWrites.get(key) ?? Promise.resolve()).then(task);
    // The queue tail must never reject, or one failed cycle would fail every later one.
    const tail = result.then(() => undefined, () => undefined);
    this.pendingWrites.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.pendingWrites.get(key) === tail) this.pendingWrites.delete(key);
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

  async release(run: MotionJobLeaseRun): Promise<void> {
    await this.assertCurrent();
    await rm(this.directoryPath(run), { recursive: true, force: true });
  }

  /**
   * Read modern and legacy entries, deleting only records that ceased to be live evidence.
   *
   * Any Motion process of the user can add entries here, so an entry is evidence only when it is the
   * object its suffix promises (a real directory for a run, a regular file for a flat legacy record,
   * never a link to either) and the record inside names that same entry. O_NOFOLLOW guards only the
   * final `lease.json`; without these checks a `.lease` link to a holder's directory returned that
   * holder twice and refused a free slot. A valid, live record under any other name (a copy, or a
   * 0.1.0-era folded name whose writer may still be running and re-reading it) is skipped without
   * being counted or removed, and so is a record that kept changing while it was read. Anything
   * else is removed like a corrupt record; removing a link unlinks the link, never its target.
   */
  async readLive(
    readRecord: (path: string) => Promise<MotionJobLeaseRecord | null | typeof LEASE_RECORD_UNSETTLED>,
    isAbandoned: (record: MotionJobLeaseRecord) => boolean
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
      await rm(path, { recursive: facts.isDirectory(), force: true }).catch(() => {});
    }
    return live;
  }

  private directoryPath(run: MotionJobLeaseRun): string {
    return join(this.root, motionJobLeaseEntryName(run.jobId, run.runNonce));
  }
}

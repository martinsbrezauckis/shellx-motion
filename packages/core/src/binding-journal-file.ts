/** File operations for immutable bindings within a caller-governed directory. */
import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, open, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";

export async function writeNoClobber(path: string, serialized: string): Promise<boolean> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
    try {
      // `link` is atomic and refuses EEXIST, unlike rename which overwrites the prior binding.
      // Until the `finally` below removes the temporary name, the new binding has two links;
      // readers ride that window out through `readSettledBindingFile`.
      await link(temporary, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST") return false;
      throw error;
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

// Allow brief filesystem stalls between promotion and removal of the temporary name.
const MULTI_LINK_SETTLE_BUDGET_MS = 1_000;
const MULTI_LINK_SETTLE_FIRST_POLL_MS = 2;
const MULTI_LINK_SETTLE_MAX_POLL_MS = 50;

/** A regular, bounded, non-symlink file whose only defect is a link count above one. */
class MultiLinkedBindingError extends Error {
  constructor() {
    super("Journal binding must be a bounded single-link regular non-symlink file.");
  }
}

/**
 * Retry only when the link count is the sole reason to refuse the read. Every attempt runs
 * the strict reader from scratch and accepts bytes only after single-link and identity checks.
 * An extra name left by a crashed writer or planted hard link still fails after the budget.
 */
export async function readSettledBindingFile(
  path: string,
  maxBytes: number,
  assertRoot: () => Promise<void>
): Promise<Buffer> {
  const deadline = performance.now() + MULTI_LINK_SETTLE_BUDGET_MS;
  for (let poll = MULTI_LINK_SETTLE_FIRST_POLL_MS; ; poll = Math.min(poll * 2, MULTI_LINK_SETTLE_MAX_POLL_MS)) {
    // A retry starts a fresh read, so recheck the caller's root authority after the wait.
    await assertRoot();
    try {
      return await readBindingFile(path, maxBytes);
    } catch (error) {
      const remaining = deadline - performance.now();
      if (!(error instanceof MultiLinkedBindingError) || remaining <= 0) throw error;
      await sleep(Math.min(poll, remaining));
    }
  }
}

/** Read a bounded direct child and verify that the opened file still matches the path. */
async function readBindingFile(path: string, maxBytes: number): Promise<Buffer> {
  const before = await lstat(path);
  assertBindingFile(before, maxBytes);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await handle.stat();
    if (!sameFile(before, opened)) throw new Error("Journal binding changed before it was opened.");
    assertBindingFile(opened, maxBytes);
    // Read one extra byte so the length check can detect growth during the read.
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    const lexicalAfter = await lstat(path);
    if (offset !== opened.size || !sameFile(opened, after) || !sameFile(after, lexicalAfter) || lexicalAfter.isSymbolicLink()) {
      throw new Error("Journal binding changed while it was read.");
    }
    assertBindingFile(after, maxBytes);
    assertBindingFile(lexicalAfter, maxBytes);
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function assertBindingFile(metadata: Stats, maxBytes: number): void {
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink < 1 || !Number.isSafeInteger(metadata.size)
    || metadata.size < 2 || metadata.size > maxBytes) {
    throw new Error("Journal binding must be a bounded single-link regular non-symlink file.");
  }
  // Checked last so that a file that is also malformed in another way is never retried.
  if (metadata.nlink !== 1) throw new MultiLinkedBindingError();
}

function sameFile(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeMs === right.mtimeMs;
}

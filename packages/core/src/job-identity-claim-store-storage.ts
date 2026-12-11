import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, rename, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CLAIM_FILE, MAX_CLAIM_BYTES, parsePointer, parseState, serializePointer, serializeState, type ClaimEntryStats, type PointerRead, type StoredState } from "./job-identity-claim-store-model";
import { assertWindowsPrivateEntryAuthorities } from "./windows-output-acl";
import type { WindowsPrivateAclTarget } from "./windows-output-acl-query";

const DIRECTORY_ERROR = "Motion job identity claim directory must be a private non-symlink directory.";
const CLAIM_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
type ClaimEntry = WindowsPrivateAclTarget & { facts: ClaimEntryStats };

export async function readClaimState(directory: string): Promise<StoredState | null> {
  try {
    const before = await claimDirectoryFacts(directory);
    const loaded = await readPrivateLeaf(join(directory, CLAIM_FILE), "Motion job identity claim state", false,
      { path: directory, kind: "directory", facts: before });
    const after = await claimDirectoryFacts(directory);
    if (!sameDirectory(before, after)) return null;
    const state = parseState(JSON.parse(loaded.raw) as unknown);
    return loaded.raw === serializeState(state) ? state : null;
  } catch {
    return null;
  }
}

export async function readClaimPointer(path: string): Promise<PointerRead> {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const loaded = await readPrivateLeaf(path, "Motion job identity claim pointer", true);
      if (Number(loaded.metadata.nlink) !== 1) {
        await delay(1);
        continue;
      }
      const pointer = parsePointer(JSON.parse(loaded.raw) as unknown);
      return loaded.raw === serializePointer(pointer) ? { kind: "pointer", pointer, metadata: loaded.metadata } : { kind: "invalid" };
    } catch (error) {
      return isMissing(error) ? { kind: "missing" } : { kind: "invalid" };
    }
  }
  return { kind: "invalid" };
}

export async function createClaimDirectory(directory: string, serialized: string): Promise<void> {
  await mkdir(directory, { mode: 0o700 });
  try {
    const before = process.platform === "win32" ? await assertClaimDirectory(directory) : undefined;
    await writePrivateLeaf(join(directory, CLAIM_FILE), serialized);
    await recheckClaimDirectory(directory, before);
  } catch (error) {
    await removeClaimDirectory(directory).catch(() => {});
    throw error;
  }
}

export async function writeStateAtomic(directory: string, serialized: string): Promise<void> {
  const before = await assertClaimDirectory(directory);
  const statePath = join(directory, CLAIM_FILE);
  const temporary = join(directory, `.${CLAIM_FILE}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writePrivateLeaf(temporary, serialized);
    await recheckClaimDirectory(directory, before);
    await rename(temporary, statePath);
    await recheckClaimDirectory(directory, before);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export async function writeNoClobber(path: string, serialized: string): Promise<boolean> {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writePrivateLeaf(temporary, serialized);
    try {
      await link(temporary, path);
      return true;
    } catch (error) {
      if (isAlreadyExists(error)) return false;
      throw error;
    }
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

/** Remove one immutable pointer only if it still names the exact inode admitted by the reader. */
export async function removeExactPointer(path: string, expected: ClaimEntryStats): Promise<boolean> {
  assertPrivateLeaf(expected, "Motion job identity claim pointer");
  const temporary = `${path}.remove-${process.pid}-${randomUUID()}.tmp`;
  try {
    await link(path, temporary);
    const [current, held] = await Promise.all([claimLstat(path), claimLstat(temporary)]);
    if (!sameLeaf(expected, current) || !sameLeaf(expected, held) || Number(current.nlink) !== 2 || Number(held.nlink) !== 2) return false;
    await unlink(path);
    return true;
  } catch (error) {
    if (isMissing(error) || isAlreadyExists(error)) return false;
    throw error;
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export async function removeClaimDirectory(directory: string): Promise<void> {
  try {
    await assertClaimDirectory(directory);
    await rm(directory, { recursive: true, force: true });
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

async function writePrivateLeaf(path: string, serialized: string): Promise<void> {
  if (process.platform !== "win32") {
    await writeFile(path, serialized, { encoding: "utf8", flag: "wx", mode: 0o600 });
    return;
  }
  // An admitted parent rules out unrelated child writers, but an inherited read grant or the
  // token's default DACL can still affect a fresh leaf. Verify it before writing any claim data.
  const handle = await open(path, "wx", 0o600);
  try {
    const facts = await handle.stat({ bigint: true });
    if (!facts.isFile() || facts.nlink !== 1n) throw new Error("Motion job identity claim leaf is not a single-link regular file.");
    const [named] = await verifyWindowsEntries([{ path, kind: "file", facts }], "Motion job identity claim leaf must be private.");
    if (named!.nlink !== 1n) throw new Error("Motion job identity claim leaf is not a single-link regular file.");
    await handle.writeFile(serialized, "utf8");
  } finally {
    await handle.close();
  }
}

async function readPrivateLeaf(
  path: string, label: string, allowTransientSecondLink = false, directory?: ClaimEntry
): Promise<{ raw: string; metadata: ClaimEntryStats }> {
  const maximumLinks = allowTransientSecondLink ? 2 : 1;
  const before = await claimLstat(path);
  assertPrivateLeaf(before, label, maximumLinks);
  if (process.platform === "win32") {
    const leaf: ClaimEntry = { path, kind: "file", facts: before };
    await verifyWindowsEntries(directory ? [directory, leaf] : [leaf], privateLeafError(label));
  }

  // Windows may lack O_NOFOLLOW. Only read after the opened handle matches the admitted name
  // using full-width NTFS file IDs, then recheck the handle and lexical path after the read.
  const handle = await open(path, CLAIM_OPEN_FLAGS);
  try {
    const windows = process.platform === "win32";
    const opened = windows ? await handle.stat({ bigint: true }) : await handle.stat();
    assertPrivateLeaf(opened, label, maximumLinks);
    if (!sameLeaf(before, opened)) throw new Error(`${label} changed before it was opened.`);
    const size = Number(opened.size);
    const bytes = Buffer.allocUnsafe(size + 1);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const after = windows ? await handle.stat({ bigint: true }) : await handle.stat();
    const lexicalAfter = await claimLstat(path);
    if (offset !== size || !sameLeaf(opened, after) || !sameLeaf(after, lexicalAfter) || lexicalAfter.isSymbolicLink()) {
      throw new Error(`${label} changed while it was read.`);
    }
    assertPrivateLeaf(after, label, maximumLinks);
    assertPrivateLeaf(lexicalAfter, label, maximumLinks);
    return { raw: bytes.subarray(0, offset).toString("utf8"), metadata: after };
  } finally {
    await handle.close();
  }
}

async function claimLstat(path: string): Promise<ClaimEntryStats> {
  return process.platform === "win32" ? await lstat(path, { bigint: true }) : await lstat(path);
}

async function claimDirectoryFacts(path: string): Promise<ClaimEntryStats> {
  const metadata = await claimLstat(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink() || hasPublicPosixMode(metadata)) {
    throw new Error(DIRECTORY_ERROR);
  }
  return metadata;
}

async function assertClaimDirectory(path: string): Promise<ClaimEntryStats> {
  const facts = await claimDirectoryFacts(path);
  if (process.platform === "win32") {
    await verifyWindowsEntries([{ path, kind: "directory", facts }], DIRECTORY_ERROR);
  }
  return facts;
}

async function recheckClaimDirectory(path: string, expected?: ClaimEntryStats): Promise<void> {
  const facts = await claimDirectoryFacts(path);
  if (process.platform === "win32" && (!expected || !sameDirectory(expected, facts))) {
    throw new Error(DIRECTORY_ERROR);
  }
}

async function verifyWindowsEntries(entries: readonly ClaimEntry[], error: string): Promise<ClaimEntryStats[]> {
  // A retained child can have explicit ACLs even under an admitted root. Reuse the native
  // owner/DACL query, and bind its result to the same lexical entries before granting authority.
  try {
    await assertWindowsPrivateEntryAuthorities(entries.map(({ path, kind }) => ({ path, kind })));
    return await Promise.all(entries.map(async ({ path, kind, facts }) => {
      const current = await claimLstat(path);
      if (!(kind === "directory" ? sameDirectory(facts, current) : sameLeaf(facts, current))) {
        throw new Error("Motion job identity claim entry changed during Windows DACL inspection.");
      }
      return current;
    }));
  } catch (cause) {
    throw new Error(error, { cause });
  }
}

function assertPrivateLeaf(metadata: ClaimEntryStats, label: string, maximumLinks = 1): void {
  const size = Number(metadata.size);
  if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink < 1 || metadata.nlink > maximumLinks || !Number.isSafeInteger(size)
    || size < 2 || size > MAX_CLAIM_BYTES || hasPublicPosixMode(metadata)) {
    throw new Error(privateLeafError(label));
  }
}

function privateLeafError(label: string): string {
  return `${label} must be a bounded private single-link regular non-symlink file.`;
}

function hasPublicPosixMode(metadata: ClaimEntryStats): boolean {
  return typeof metadata.mode === "number" && (metadata.mode & 0o077) !== 0;
}

function sameLeaf(left: ClaimEntryStats, right: ClaimEntryStats): boolean {
  return right.isFile() && !right.isSymbolicLink() && left.dev === right.dev && left.ino === right.ino
    && left.size === right.size && left.mtimeMs === right.mtimeMs
    && (!("mtimeNs" in left) || ("mtimeNs" in right && left.mtimeNs === right.mtimeNs));
}

function sameDirectory(left: ClaimEntryStats, right: ClaimEntryStats): boolean {
  return right.isDirectory() && !right.isSymbolicLink() && left.dev === right.dev && left.ino === right.ino;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function isAlreadyExists(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "EEXIST";
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

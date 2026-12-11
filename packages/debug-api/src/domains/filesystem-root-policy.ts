import { lstat, realpath } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

/** Callers establish lexical containment before walking the candidate's components. */
export async function hasNoSymlinkBelowRoot(root: string, candidate: string, allowMissing = false): Promise<boolean> {
  const relation = relative(root, candidate);
  if (relation === "") return true;
  let cursor = root;
  for (const segment of relation.split(/[\\/]+/)) {
    cursor = join(cursor, segment);
    try {
      if ((await lstat(cursor)).isSymbolicLink()) return false;
    } catch (error) {
      if (allowMissing && isMissingPathError(error)) return true;
      throw error;
    }
  }
  return true;
}

export async function canonicalPathForSafety(path: string): Promise<string> {
  const lexical = resolve(path);
  try {
    return await realpath(lexical);
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    const parent = resolve(lexical, "..");
    return parent === lexical ? lexical : join(await canonicalPathForSafety(parent), basename(lexical));
  }
}

export function isInside(parent: string, candidate: string): boolean {
  const relation = relative(resolve(parent), resolve(candidate));
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation));
}

export function isMissingPathError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === "ENOENT";
}

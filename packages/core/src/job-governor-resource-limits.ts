import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, realpath, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";
import type { LocalMotionJobEvidence } from "./job-governor";
import { LocalMotionJobError } from "./job-governor-evidence";
import { windowsProcessInventoryRows } from "./windows-process-inventory";
import { motionDocumentFrameCount } from "./frame-sampling";

const execFileAsync = promisify(execFile);

const MIB = 1024 * 1024;
const MAX_RENDER_DIMENSION = 7_680;
const MAX_RENDER_PIXELS = 7_680 * 4_320;
const MAX_RENDER_FRAMES = 216_000;

/**
 * What a WHOLE-DOCUMENT render actually meets, as opposed to what one allocation may not exceed.
 *
 * `MAX_RENDER_FRAMES` above is an allocation guard: it stops a frame list from becoming an
 * input-controlled memory exhaustion path. It is not the budget a delivery render passes. Every
 * non-still render walks a materialised frame sequence, and the CLI refuses that sequence above
 * 36,000 frames or 80e9 pixel-frames (`materializedFrameSequenceStaticRefusal` in
 * `packages/core/src/materialized-frame-preflight.ts`) — which is reached long before 216,000
 * frames.
 *
 * Authoring paths therefore bound documents by THIS pair. Bounding by the looser allocation guard
 * would let an authoring command accept a document the very next render refuses, which is the
 * failure this whole policy exists to prevent: a bound that disagrees with the thing enforcing it
 * later is a second lie, not a safety net. `packages/cli/src/main.test.ts` pins the two copies of
 * these numbers to each other, so a change to one fails the other's suite.
 */
const MAX_RENDER_SEQUENCE_FRAMES = 36_000;
const MAX_RENDER_SEQUENCE_PIXEL_FRAMES = 80_000_000_000;

/**
 * Frame-rate window for an authored document.
 *
 * Not invented here: `buildScriptedVideoFromSourceImport` in `source-import.ts` already bounds an
 * authored document to `fps` 1..120 (alongside 16..7680 and 16..4320 sides, which are the same
 * frame guard read a different way), and the published `motion.package.create` contract already
 * declares `minimum: 1`. This makes that window the one every authoring path shares rather than one
 * importer's private opinion.
 */
const MIN_DOCUMENT_FPS = 1;
const MAX_DOCUMENT_FPS = 120;

/** Rejects hostile dimensions before native allocation or Chromium context creation. */
export function assertLocalMotionFrameBudget(input: {
  width: number;
  height: number;
  deviceScaleFactor?: number;
}): void {
  const scale = input.deviceScaleFactor ?? 1;
  if (
    !Number.isSafeInteger(input.width)
    || !Number.isSafeInteger(input.height)
    || input.width <= 0
    || input.height <= 0
    || input.width > MAX_RENDER_DIMENSION
    || input.height > MAX_RENDER_DIMENSION
    || !Number.isFinite(scale)
    || scale <= 0
    || scale > 4
    || input.width * input.height * scale * scale > MAX_RENDER_PIXELS
  ) {
    throw new LocalMotionJobError(
      "job_input_budget_exceeded",
      `Motion frame exceeds the local ${MAX_RENDER_DIMENSION}-pixel side or ${MAX_RENDER_PIXELS}-pixel output budget.`
    );
  }
}

/** Prevents frame-list allocation from becoming an input-controlled memory exhaustion path. */
export function assertLocalMotionFrameCountBudget(frameCount: number): void {
  if (!Number.isSafeInteger(frameCount) || frameCount < 0 || frameCount > MAX_RENDER_FRAMES) {
    throw new LocalMotionJobError(
      "job_input_budget_exceeded",
      `Motion job exceeds the local ${MAX_RENDER_FRAMES}-frame budget.`
    );
  }
}

/**
 * The document shape this installation can actually render, in numbers an authoring surface can
 * quote back to its caller.
 *
 * Every value here is one of the guards above or the CLI render budget, never a fresh opinion, so a
 * refusal at authoring time and a refusal at render time name the same limit.
 */
export const MOTION_DOCUMENT_LIMITS = Object.freeze({
  /** Longest side of one frame, from `assertLocalMotionFrameBudget`. */
  maxDimension: MAX_RENDER_DIMENSION,
  /** Pixels in one frame, from `assertLocalMotionFrameBudget` (7680 x 4320). */
  maxFramePixels: MAX_RENDER_PIXELS,
  minFps: MIN_DOCUMENT_FPS,
  maxFps: MAX_DOCUMENT_FPS,
  /** Frames a delivery render materialises, from the CLI frame-sequence budget. */
  maxFrames: MAX_RENDER_SEQUENCE_FRAMES,
  /** frames x width x height, from the CLI frame-sequence budget. */
  maxPixelFrames: MAX_RENDER_SEQUENCE_PIXEL_FRAMES,
  /**
   * Longest document the frame budget allows, which is the budget spent at the slowest legal frame
   * rate. Derived rather than chosen: at 1 fps, 36,000 frames is 36,000,000 ms (10 hours), and any
   * higher frame rate reaches the frame budget sooner.
   */
  maxDurationMs: (MAX_RENDER_SEQUENCE_FRAMES * 1_000) / MIN_DOCUMENT_FPS,
});

// The one frame-count formula lives in frame-sampling.ts (shared by the CLI, Debug API and the encoder
// budget check); re-exported here so existing callers of this module keep their import.
export { motionDocumentFrameCount } from "./frame-sampling";

/**
 * Why this machine could not render a document of this shape, or undefined when it can.
 *
 * Returns a message rather than throwing because the callers are authoring surfaces that report a
 * refusal to an agent, and every message names the accepted range: an agent that is told "width is
 * too large" learns nothing it can act on, while "an integer from 1 to 7680" is a retry.
 *
 * @param document the authored width/height/fps/durationMs
 * @returns a sentence naming the field, the received value and the accepted range, or undefined
 */
export function motionDocumentBudgetError(document: {
  width: number;
  height: number;
  fps: number;
  durationMs: number;
}): string | undefined {
  const { width, height, fps, durationMs } = document;
  const limits = MOTION_DOCUMENT_LIMITS;
  for (const [field, value] of [["width", width], ["height", height]] as const) {
    if (!Number.isSafeInteger(value) || value < 1 || value > limits.maxDimension) {
      return `${field} must be an integer from 1 to ${limits.maxDimension}; received ${value}.`;
    }
  }
  if (width * height > limits.maxFramePixels) {
    return `frame is ${width}x${height} = ${width * height} pixels; this machine renders at most `
      + `${limits.maxFramePixels} pixels per frame (7680x4320). Lower the width or the height.`;
  }
  if (!Number.isFinite(fps) || fps < limits.minFps || fps > limits.maxFps) {
    return `fps must be a number from ${limits.minFps} to ${limits.maxFps}; received ${fps}.`;
  }
  // Only finiteness and sign here. The ceiling is deliberately left to the frame rule below, which
  // knows the frame rate: `maxDurationMs` is the budget spent at 1 fps, so quoting it to someone
  // authoring at 60 fps would name a limit twice as generous as the one about to refuse them.
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return `durationMs must be a number greater than 0, and short enough to stay inside the `
      + `${limits.maxFrames}-frame render budget (at most ${limits.maxDurationMs} at 1 fps, less at `
      + `higher frame rates); received ${durationMs}.`;
  }
  const frames = motionDocumentFrameCount(durationMs, fps);
  if (frames > limits.maxFrames) {
    const longestMs = Math.floor((limits.maxFrames * 1_000) / fps);
    return `${durationMs}ms at ${fps} fps needs ${frames} frames; this machine renders at most `
      + `${limits.maxFrames} frames, so at ${fps} fps the longest document is ${longestMs}ms. `
      + "Lower durationMs or fps.";
  }
  const pixelFrames = frames * width * height;
  if (!Number.isSafeInteger(pixelFrames) || pixelFrames > limits.maxPixelFrames) {
    const longestMs = Math.floor((limits.maxPixelFrames / (width * height)) * 1_000 / fps);
    return `${frames} frames at ${width}x${height} is ${pixelFrames} pixel-frames; this machine `
      + `renders at most ${limits.maxPixelFrames}, so at this size and ${fps} fps the longest `
      + `document is ${longestMs}ms. Lower the resolution, durationMs or fps.`;
  }
  return undefined;
}

export async function freeScratchBytes(scratchRoot: string): Promise<number> {
  const facts = await statfs(scratchRoot, { bigint: true });
  return safeBigIntToNumber(facts.bavail * facts.bsize);
}

/**
 * Create a scratch directory without traversing an existing symlink/junction component.
 * `mkdir({recursive:true})` is intentionally avoided: it can follow a package-controlled reparse
 * point before a later realpath check notices the escape.
 */
export async function prepareLocalMotionScratchRoot(scratchRoot: string): Promise<string> {
  const requested = await canonicalScratchRequest(resolve(scratchRoot));
  if (dirname(requested) === requested) throw scratchPathError();
  const chain: string[] = [];
  let cursor = requested;
  while (dirname(cursor) !== cursor) {
    chain.unshift(cursor);
    cursor = dirname(cursor);
  }

  for (const component of chain) {
    let facts: Awaited<ReturnType<typeof lstat>>;
    try {
      facts = await lstat(component);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw scratchPathError();
      }
      try {
        await mkdir(component, { mode: 0o700 });
        facts = await lstat(component);
      } catch {
        throw scratchPathError();
      }
    }
    if (!facts.isDirectory() || facts.isSymbolicLink()) throw scratchPathError();
    let canonical: string;
    try {
      canonical = await realpath(component);
    } catch {
      throw scratchPathError();
    }
    if (!sameCanonicalPath(canonical, component)) throw scratchPathError();
  }
  return requested;
}

async function canonicalScratchRequest(requested: string): Promise<string> {
  // macOS commonly exposes TMPDIR through the root-owned /var -> /private/var alias. The current
  // workspace and OS temp directory are host-selected trust anchors, so canonicalize only those
  // prefixes before rejecting every later symlink/reparse component.
  for (const base of [resolve(process.cwd()), resolve(tmpdir())]) {
    if (requested !== base && !requested.startsWith(`${base}${process.platform === "win32" ? "\\" : "/"}`)) continue;
    let canonicalBase: string;
    try {
      canonicalBase = await realpath(base);
    } catch {
      continue;
    }
    return resolve(canonicalBase, requested.slice(base.length).replace(/^[/\\]+/, ""));
  }
  return requested;
}

/** Cross-platform best-effort RSS for a process and descendants, bounded by local OS facts. */
export async function processTreeRssBytes(pid: number): Promise<number> {
  if (!Number.isSafeInteger(pid) || pid <= 0) return 0;
  if (process.platform === "linux") return linuxProcessTreeRssBytes(pid);
  if (process.platform === "darwin") return psProcessTreeRssBytes(pid);
  if (process.platform === "win32") return windowsProcessTreeRssBytes(pid);
  return 0;
}

export function processTreeRssScope(): LocalMotionJobEvidence["rssScope"] {
  if (process.platform === "linux" || process.platform === "darwin" || process.platform === "win32") return "process-tree";
  return "unavailable";
}

function sameCanonicalPath(left: string, right: string): boolean {
  const normalizedLeft = resolve(left);
  const normalizedRight = resolve(right);
  return process.platform === "win32"
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

function scratchPathError(): LocalMotionJobError {
  return new LocalMotionJobError(
    "job_scratch_path_unsafe",
    "Motion job scratch root must be a canonical directory without symlink or reparse-point components."
  );
}

async function linuxProcessTreeRssBytes(rootPid: number): Promise<number> {
  const pending = [rootPid];
  const seen = new Set<number>();
  let total = 0;
  while (pending.length > 0 && seen.size < 4_096) {
    const pid = pending.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    const [status, children] = await Promise.all([
      readFile(`/proc/${pid}/status`, "utf8").catch(() => ""),
      readFile(`/proc/${pid}/task/${pid}/children`, "utf8").catch(() => ""),
    ]);
    const rss = status.match(/^VmRSS:\s+(\d+)\s+kB$/m);
    if (rss) total += Number(rss[1]) * 1024;
    for (const child of children.trim().split(/\s+/)) {
      const childPid = Number(child);
      if (Number.isSafeInteger(childPid) && childPid > 0 && !seen.has(childPid)) pending.push(childPid);
    }
  }
  if (pending.length > 0) throw new Error("Motion process tree exceeds the 4096-process inspection budget.");
  return total;
}

async function psProcessTreeRssBytes(rootPid: number): Promise<number> {
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,rss="], { encoding: "utf8", timeout: 5_000, maxBuffer: 4 * MIB });
  const rows = stdout.trim().split("\n").map((line) => {
    const [pid, parentPid, rssKb] = line.trim().split(/\s+/).map(Number);
    return { pid, parentPid, rssBytes: rssKb * 1024 };
  }).filter((row) => Number.isSafeInteger(row.pid) && Number.isSafeInteger(row.parentPid) && Number.isFinite(row.rssBytes));
  return sumBoundedProcessTreeRss(rows, rootPid);
}

async function windowsProcessTreeRssBytes(pid: number): Promise<number> {
  return sumBoundedProcessTreeRss(await windowsProcessInventoryRows(), pid);
}

/** Sum one root and all descendants without accepting an unbounded host process inventory. */
export function sumBoundedProcessTreeRss(rows: unknown[], rootPid: number, maxProcesses = 4_096): number {
  if (!Number.isSafeInteger(rootPid) || rootPid <= 0 || !Number.isSafeInteger(maxProcesses) || maxProcesses < 1 || maxProcesses > 65_536) {
    throw new Error("Motion process tree RSS input is invalid.");
  }
  const normalized = rows.flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const record = value as Record<string, unknown>;
    const pid = Number(record.pid);
    const parentPid = Number(record.parentPid);
    const rssBytes = Number(record.rssBytes);
    return Number.isSafeInteger(pid) && pid > 0 && Number.isSafeInteger(parentPid) && parentPid >= 0 && Number.isFinite(rssBytes) && rssBytes >= 0
      ? [{ pid, parentPid, rssBytes: Math.min(Number.MAX_SAFE_INTEGER, Math.floor(rssBytes)) }]
      : [];
  });
  const children = new Map<number, number[]>();
  for (const row of normalized) {
    const group = children.get(row.parentPid) ?? [];
    group.push(row.pid);
    children.set(row.parentPid, group);
  }
  const family = new Set<number>();
  const pending = [rootPid];
  while (pending.length > 0) {
    const pid = pending.shift()!;
    if (family.has(pid)) continue;
    if (family.size >= maxProcesses) throw new Error(`Motion process tree exceeds the ${maxProcesses}-process inspection budget.`);
    family.add(pid);
    for (const childPid of children.get(pid) ?? []) if (!family.has(childPid)) pending.push(childPid);
  }
  return normalized.filter((row) => family.has(row.pid)).reduce((sum, row) => Math.min(Number.MAX_SAFE_INTEGER, sum + row.rssBytes), 0);
}

function safeBigIntToNumber(value: bigint): number {
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value);
}

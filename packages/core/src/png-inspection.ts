import { open } from "node:fs/promises";
import { decodePngRgba, MAX_MOTION_PNG_ENCODED_BYTES, type DecodedPngRgba } from "./png-rgba-decode";
import { inspectRgba } from "./png-quality-stats";
import { hashBuffer } from "./receipts";
import type { PngQuality, PngQualityResult, PngRegion } from "./quality";

export async function inspectPngFile(path: string): Promise<PngQualityResult> {
  const snapshot = await inspectPngFileSnapshot(path);
  return snapshot.ok ? snapshot.quality : snapshot;
}

export async function inspectPngFileSnapshot(path: string): Promise<
  | { ok: true; decoded: DecodedPngRgba; quality: PngQuality }
  | { ok: false; code: "invalid_png"; message: string }
> {
  try {
    return inspectPngSnapshot(await readBoundedPngFile(path));
  } catch (error) {
    return {
      ok: false,
      code: "invalid_png",
      message: `Unable to read frame ${path}: ${error instanceof Error ? error.message : String(error)}`
    };
  }
}

export async function inspectPngFileRegion(path: string, region: PngRegion): Promise<PngQualityResult> {
  return inspectPngRegionBuffer(await readBoundedPngFile(path), region);
}

/** A descriptor-bound read whose allocation and every read stay inside the encoded PNG ceiling. */
export async function readBoundedPngFile(path: string): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const initial = await handle.stat();
    if (!initial.isFile()) throw new Error("PNG frame must be a regular file.");
    if (!Number.isSafeInteger(initial.size) || initial.size > MAX_MOTION_PNG_ENCODED_BYTES) {
      throw new Error(`PNG encoded bytes exceed the ${MAX_MOTION_PNG_ENCODED_BYTES}-byte frame budget.`);
    }
    const bytes = Buffer.allocUnsafe(initial.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (result.bytesRead === 0) throw new Error("PNG frame changed while it was read.");
      offset += result.bytesRead;
    }
    const probe = Buffer.alloc(1);
    if ((await handle.read(probe, 0, 1, offset)).bytesRead !== 0 || (await handle.stat()).size !== initial.size) {
      throw new Error("PNG frame changed while it was read.");
    }
    return bytes;
  } finally {
    await handle.close();
  }
}

export function inspectPngBuffer(png: Buffer): PngQualityResult {
  const snapshot = inspectPngSnapshot(png);
  return snapshot.ok ? snapshot.quality : snapshot;
}

function inspectPngSnapshot(png: Buffer) {
  try {
    const decoded = decodePngRgba(png);
    return { ok: true as const, decoded, quality: inspectRgba(decoded, hashBuffer(png)) };
  } catch (error) {
    return {
      ok: false as const,
      code: "invalid_png" as const,
      message: error instanceof Error ? error.message : String(error)
    };
  }
}

export function inspectPngRegionBuffer(png: Buffer, region: PngRegion): PngQualityResult {
  try {
    return inspectDecodedPngRegion(decodePngRgba(png), region);
  } catch (error) {
    return { ok: false, code: "invalid_png", message: error instanceof Error ? error.message : String(error) };
  }
}

export function inspectDecodedPngRegion(decoded: DecodedPngRgba, region: PngRegion): PngQualityResult {
  try {
    const clipped = extractRgbaRegion(decoded, region);
    return inspectRgba(clipped, hashBuffer(clipped.rgba));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: message.startsWith("Invalid PNG region") ? "invalid_region" : "invalid_png",
      message
    };
  }
}

function extractRgbaRegion(
  input: { width: number; height: number; rgba: Buffer },
  region: PngRegion
): { width: number; height: number; rgba: Buffer } {
  if (!Number.isInteger(region.x) || !Number.isInteger(region.y) || !Number.isInteger(region.width) || !Number.isInteger(region.height)) {
    throw new Error("Invalid PNG region: x, y, width, and height must be integers.");
  }
  if (region.x < 0 || region.y < 0 || region.width <= 0 || region.height <= 0) {
    throw new Error("Invalid PNG region: x and y must be non-negative, width and height must be positive.");
  }
  if (region.x + region.width > input.width || region.y + region.height > input.height) {
    throw new Error(`Invalid PNG region: ${region.x},${region.y} ${region.width}x${region.height} exceeds ${input.width}x${input.height}.`);
  }

  const rgba = Buffer.alloc(region.width * region.height * 4);
  for (let y = 0; y < region.height; y += 1) {
    const sourceStart = ((region.y + y) * input.width + region.x) * 4;
    const sourceEnd = sourceStart + region.width * 4;
    input.rgba.copy(rgba, y * region.width * 4, sourceStart, sourceEnd);
  }
  return { width: region.width, height: region.height, rgba };
}

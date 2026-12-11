import { inspectDecodedPngRegion, inspectPngFileSnapshot } from "./png-inspection";
import { summarizeFrameQuality, type FrameQualitySummary, type PngRegion } from "./quality";

const PIXEL_LABELS = {
  minDarkPixels: "dark",
  minBrightPixels: "bright",
  minEdgePixels: "edge",
  minChromaPixels: "chroma-rich",
  minTransparentPixels: "transparent",
  minNonTransparentPixels: "non-transparent"
} as const;
type PixelThreshold = keyof typeof PIXEL_LABELS;
type Threshold = PixelThreshold | "minLumaRange";
type Measurements = Partial<Pick<FrameQualitySummary, Threshold>>;

// Keep the first failing threshold stable within a frame or region for receipt diagnostics.
const FRAME_THRESHOLDS = [
  "minBrightPixels", "minEdgePixels", "minLumaRange", "minChromaPixels",
  "minTransparentPixels", "minNonTransparentPixels"
] as const;
const REGION_THRESHOLDS = [
  "minDarkPixels", "minBrightPixels", "minEdgePixels", "minTransparentPixels", "minNonTransparentPixels"
] as const;

export type QualityManifestRegion = PngRegion & { id: string } & Record<(typeof REGION_THRESHOLDS)[number], number>;

export type QualityRegionResult = { id: string; region: PngRegion } & (
  | { ok: true; quality: FrameQualitySummary }
  | { ok: false; quality?: FrameQualitySummary; error: { code: string; message: string } }
);

export async function inspectQualitySample(path: string): Promise<
  | { ok: true; quality: FrameQualitySummary; inspectRegions: (regions: QualityManifestRegion[]) => QualityRegionResult[] }
  | { ok: false; message: string }
> {
  const snapshot = await inspectPngFileSnapshot(path);
  if (!snapshot.ok) return { ok: false, message: snapshot.message };
  // Score every requested crop from the same decoded bytes as the full-frame metrics.
  return {
    ok: true,
    quality: summarizeFrameQuality([snapshot.quality]),
    inspectRegions: (regions) => regions.map(({ id, x, y, width, height, ...thresholds }) => {
      const region = { x, y, width, height };
      const inspected = inspectDecodedPngRegion(snapshot.decoded, region);
      if (!inspected.ok) {
        return { ok: false, id, region, error: { code: inspected.code, message: inspected.message } };
      }
      const quality = summarizeFrameQuality([inspected]);
      const error = thresholdFailure(`Region ${id}`, quality, thresholds, REGION_THRESHOLDS);
      return error ? { ok: false, id, region, quality, error } : { ok: true, id, region, quality };
    })
  };
}

export function frameQualityFailure(quality: Measurements, thresholds: Partial<Record<Threshold, number>>) {
  return thresholdFailure("Extracted frame", quality, thresholds, FRAME_THRESHOLDS);
}

function thresholdFailure(
  subject: string,
  quality: Measurements,
  thresholds: Partial<Record<Threshold, number>>,
  order: readonly Threshold[]
): { code: "visual_quality_failed"; message: string } | undefined {
  for (const key of order) {
    const expected = thresholds[key] ?? 0;
    const actual = quality[key];
    if (actual !== undefined && actual < expected) {
      const measurement = key === "minLumaRange" ? `luma range ${actual}` : `${actual} ${PIXEL_LABELS[key]} pixels`;
      return { code: "visual_quality_failed", message: `${subject} has ${measurement}; expected at least ${expected}.` };
    }
  }
}

export function readQualityManifestRegions(
  value: unknown,
  sampleIndex: number,
  numberDescription: "non-negative number" | "non-negative finite number"
): QualityManifestRegion[] {
  if (value === undefined) return [];
  const path = `samples/${sampleIndex}/regions`;
  if (!Array.isArray(value)) throw new Error(`${path} must be an array.`);
  return value.map((region, index) => {
    const regionPath = `${path}/${index}`;
    if (typeof region !== "object" || region === null || Array.isArray(region)) {
      throw new Error(`${regionPath} must be an object.`);
    }
    const record = Object.fromEntries(Object.entries(region));
    const id = typeof record.id === "string" && record.id.trim() ? record.id.trim() : `region_${index + 1}`;
    const geometry = {
      x: readRegionInteger(record.x, `${regionPath}/x`, 0),
      y: readRegionInteger(record.y, `${regionPath}/y`, 0),
      width: readRegionInteger(record.width, `${regionPath}/width`, 1),
      height: readRegionInteger(record.height, `${regionPath}/height`, 1)
    };
    const thresholds = {} as Record<(typeof REGION_THRESHOLDS)[number], number>;
    for (const key of REGION_THRESHOLDS) {
      const threshold = record[key];
      if (threshold !== undefined && (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0)) {
        throw new Error(`${regionPath}/${key} must be a ${numberDescription}.`);
      }
      thresholds[key] = threshold ?? 0;
    }
    return { id, ...geometry, ...thresholds };
  });
}

function readRegionInteger(value: unknown, path: string, minimum: 0 | 1): number {
  if (typeof value === "number" && Number.isInteger(value) && value >= minimum) return value;
  throw new Error(`${path} must be a ${minimum === 0 ? "non-negative" : "positive"} integer.`);
}

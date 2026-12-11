import { describe, expect, it } from "vitest";
import { motionDocumentFrameCount, sequenceFrameIndexForAtMs, streamingFrameTimestampMs } from "./frame-sampling";

describe("frame sampling", () => {
  it("counts partial frames and keeps invalid inputs at the minimum estimate", () => {
    expect(motionDocumentFrameCount(1001, 24)).toBe(25);
    for (const [durationMs, fps] of [[Infinity, 24], [0, 24], [1000, NaN], [1000, 0]] as const) {
      expect(motionDocumentFrameCount(durationMs, fps)).toBe(1);
    }
  });

  it("rounds frame timestamps and clamps them within the document", () => {
    expect(streamingFrameTimestampMs(-1, 24, 1000)).toBe(0);
    expect(streamingFrameTimestampMs(1, 24, 1000)).toBe(42);
    expect(streamingFrameTimestampMs(24, 24, 1000)).toBe(999);
  });

  it("returns an in-range sequence index for timestamps before, within and beyond the document", () => {
    expect(sequenceFrameIndexForAtMs(NaN, 1000, 24)).toBe(0);
    expect(sequenceFrameIndexForAtMs(-1, 1000, 24)).toBe(0);
    expect(sequenceFrameIndexForAtMs(42, 1000, 24)).toBe(1);
    expect(sequenceFrameIndexForAtMs(1200, 1000, 24)).toBe(23);
  });
});

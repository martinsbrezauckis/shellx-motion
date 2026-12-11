import type { ProbeMediaResult } from "./index.js";

export function frameFileName(frameIndex: number): string {
  return `${String(frameIndex + 1).padStart(6, "0")}.png`;
}

export function pngQualityMedia(
  path: string,
  png: { width: number; height: number },
  sequence?: { durationMs: number; fps: number }
): ProbeMediaResult {
  return {
    ok: true,
    path,
    codec: "png",
    width: png.width,
    height: png.height,
    durationMs: sequence ? sequence.durationMs : 0,
    fps: sequence ? sequence.fps : 0,
    container: sequence ? "image-sequence" : "image",
    color: { pixelFormat: null, space: null, transfer: null, primaries: null, range: null },
    alpha: { present: false, mode: null, pixelFormat: null, decoder: null },
    audio: { present: false, streamCount: 0, streams: [] }
  };
}

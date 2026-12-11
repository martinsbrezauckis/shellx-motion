/** Frame counts include a partial last frame and are at least one for authoring estimates. */
export function motionDocumentFrameCount(durationMs: number, fps: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0 || !Number.isFinite(fps) || fps <= 0) return 1;
  return Math.max(1, Math.ceil((durationMs / 1_000) * fps));
}

/** The final-render timeline authority: round frame clock positions and clamp to the last millisecond. */
export function streamingFrameTimestampMs(frameIndex: number, fps: number, durationMs: number): number {
  const atMs = Math.round((frameIndex * 1000) / fps);
  return Math.max(0, Math.min(atMs, Math.max(0, durationMs - 1)));
}

/** Clamp the requested time before rounding, then cap the resulting index to the sequence. */
export function sequenceFrameIndexForAtMs(atMs: number, durationMs: number, fps: number): number {
  const frameCount = motionDocumentFrameCount(durationMs, fps);
  if (!Number.isFinite(atMs) || atMs <= 0) return 0;
  const clampedAtMs = Math.min(atMs, Math.max(0, durationMs - 1));
  const frameIndex = Math.round((clampedAtMs / 1000) * fps);
  return Math.max(0, Math.min(frameIndex, frameCount - 1));
}

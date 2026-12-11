import assert from "node:assert/strict";

export function readStreamedBrowserFrames(receipt: unknown, expectedFrameCount: number) {
  const transport = readField(readField(receipt, "output"), "frameTransport");
  assert.equal(readField(transport, "delivery"), "streamed");
  assert.equal(readField(transport, "frameLane"), "browser");
  assert.equal(readField(transport, "retainedFrameCount"), 0);
  const count = readField(transport, "frameCount");
  assert.equal(count, expectedFrameCount);

  // The streamed producer receipts the last browser frame with its feature evidence.
  const producer = readField(readField(transport, "producer"), "evidence");
  const terminalFrame = readField(producer, "terminalFrame");
  assert.equal(readField(terminalFrame, "index"), expectedFrameCount - 1);
  return { count, output: readField(terminalFrame, "output") };
}

export function readField(value: unknown, key: string): unknown {
  assert(typeof value === "object" && value !== null && !Array.isArray(value), `Expected object while reading ${key}.`);
  return Reflect.get(value, key);
}

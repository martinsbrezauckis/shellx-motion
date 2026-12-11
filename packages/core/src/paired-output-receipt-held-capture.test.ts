import { createHash } from "node:crypto";
import { link, mkdtemp, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  captureExactHeldPair,
  retainReleasedHeldPairCapture,
  withRetainedPairedPublishedPairReadCapture,
} from "./paired-output-receipt-held-capture";

const contents = { output: "verified media", receipt: "verified receipt" };

async function prepareMember(root: string, name: keyof typeof contents) {
  const path = join(root, name);
  const stage = join(root, `${name}.stage`);
  const anchor = join(root, `${name}.anchor`);
  const bytes = Buffer.from(contents[name]);
  await writeFile(stage, bytes);
  await link(stage, anchor);
  await link(stage, path);
  const facts = await stat(path);
  const { dev, ino, size, mtimeMs, ctimeMs, nlink } = facts;
  return { path, stage, anchor, identity: { dev, ino, size, mtimeMs, ctimeMs, nlink },
    evidence: { byteLength: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") } };
}

it("rebaselines ctime after releasing the private links when the filesystem clock steps back", async () => {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-held-capture-"));
  try {
    const output = await prepareMember(root, "output");
    const receipt = await prepareMember(root, "receipt");
    const before = { output: output.identity, receipt: receipt.identity };
    const evidence = { output: output.evidence, receipt: receipt.evidence };
    const capture = await captureExactHeldPair(output.path, receipt.path, before);
    try {
      await unlink(output.stage);
      await unlink(output.anchor);
      await unlink(receipt.stage);
      await unlink(receipt.anchor);
      const realStat = capture.receipt.stat.bind(capture.receipt);
      const rolledBackCtime = receipt.identity.ctimeMs - 1_000;
      const clock = vi.spyOn(capture.receipt, "stat").mockImplementation(async () =>
        Object.assign(await realStat(), { ctimeMs: rolledBackCtime }));
      try {
        const released = await retainReleasedHeldPairCapture(before, capture, evidence);
        await withRetainedPairedPublishedPairReadCapture(released, { outputMaxBytes: 64, receiptMaxBytes: 64 }, async (read) => {
          await expect(read.hashOutput()).resolves.toEqual(output.evidence);
          await expect(read.readReceipt()).resolves.toEqual({ ...receipt.evidence, bytes: Buffer.from(contents.receipt) });
        });
        expect(released.receipt).toEqual({ ...receipt.identity, ctimeMs: rolledBackCtime, nlink: 1 });
      } finally {
        clock.mockRestore();
      }
    } finally {
      await Promise.all([capture.output.close(), capture.receipt.close()]);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import { readFile, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../../packages/cli/src/main";
import { readField, readStreamedBrowserFrames } from "./render-rich-smoke-evidence";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const packageRoot = join(repoRoot, "fixtures", "packages", "fixed-scene3d");
const outRoot = join(repoRoot, ".scratch", "fixed-scene3d-smoke");
const outputPath = join(outRoot, "fixed-scene3d.mp4");

await rm(outRoot, { recursive: true, force: true });
const render = await runCli([
  "render",
  packageRoot,
  "--lane",
  "ffmpeg",
  "--out",
  outputPath,
  "--min-unique-frames",
  "8"
], { scratchRoot: join(outRoot, "frames") });

assert(render.ok, `Fixed scene3d render failed: ${JSON.stringify(render, null, 2)}`);
assert.equal(readField(render, "lane"), "ffmpeg");
assert.equal(readField(render, "frameLane"), "browser");
assert.equal(readField(render, "preset"), "mp4-h264");
const receipt = readField(render, "receipt");
const frames = readStreamedBrowserFrames(receipt, 29);
await stat(outputPath);
const bytes = await readFile(outputPath);
assert.equal(bytes.subarray(4, 8).toString("ascii"), "ftyp");

const scenes3d = readField(frames.output, "scenes3d");
assert.deepEqual(readField(scenes3d, "layers"), [{
  layerId: "product-stage",
  objectCount: 4,
  meshObjectCount: 0,
  meshVertexCount: 0,
  triangleCount: 0,
  primitives: ["box", "plane", "pyramid"],
  sourceFormats: [],
  orbitDegPerSecond: 28
}]);

const quality = await runCli([
  "quality-check",
  outputPath,
  "--at-ms",
  "700",
  "--expect-width",
  "320",
  "--expect-height",
  "180",
  "--min-edge-pixels",
  "900",
  "--min-non-transparent-pixels",
  "50000",
  "--preview-package",
  packageRoot,
  "--preview-lane",
  "browser",
  "--max-changed-pixels",
  "57600",
  "--max-mean-diff",
  "12",
  "--min-psnr-db",
  "22"
], { scratchRoot: join(outRoot, "quality") });

assert(quality.ok, `Fixed scene3d quality gate failed: ${JSON.stringify(quality, null, 2)}`);
console.log(JSON.stringify({
  ok: true,
  command: "render-fixed-scene3d:smoke",
  packageRoot,
  outputPath,
  bytes: bytes.byteLength,
  frames: frames.count,
  receiptPath: readField(render, "receiptPath"),
  scene3dEvidence: scenes3d,
  quality: {
    framePath: readField(quality, "framePath"),
    visualDiff: readField(quality, "visualDiff")
  }
}, null, 2));

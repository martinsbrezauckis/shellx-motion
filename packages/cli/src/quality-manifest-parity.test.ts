import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { inflateSync } from "node:zlib";
import { dispatchDebugCommand } from "@shellx-motion/debug-api";
import type { FfmpegRunner } from "@shellx-motion/renderer-ffmpeg";
import { expect, it, vi } from "vitest";
import { runCli } from "./main";
import { rgbaPng } from "./main.test-support";

vi.mock("node:zlib", { spy: true });

it("scores the same frame and regions in CLI and Debug with one PNG decode per sample", async () => {
  const root = await mkdtemp(join(tmpdir(), "motion-quality-parity-"));
  const inputPath = join(root, "sample.mp4");
  const manifestPath = join(root, "quality.json");
  const frame = rgbaPng(2, 1, [[0, 0, 0, 255], [255, 255, 255, 255]]);
  const runner: FfmpegRunner = async (command) => {
    if (command.executable.includes("ffprobe")) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          streams: [{ codec_type: "video", codec_name: "h264", width: 2, height: 1, avg_frame_rate: "30/1" }],
          format: { duration: "1.000000", format_name: "mov,mp4" }
        }),
        stderr: ""
      };
    }
    const output = command.args.at(-1)!;
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, frame);
    return { exitCode: 0, stdout: "", stderr: "" };
  };

  try {
    await writeFile(inputPath, "media fixture");
    await writeFile(manifestPath, JSON.stringify({
      schema: "shellx-motion/quality-manifest@1",
      samples: [{
        id: "contrast", atMs: 0, minLumaRange: 255,
        regions: [
          { x: 0, y: 0, width: 1, height: 1, minDarkPixels: 1 },
          { id: " white ", x: 1, y: 0, width: 1, height: 1, minBrightPixels: 1 }
        ]
      }]
    }));
    const decode = vi.mocked(inflateSync);
    decode.mockClear();
    const cli = await runCli(["quality-check", inputPath, "--manifest", manifestPath], {
      ffmpegRunner: runner,
      scratchRoot: join(root, "cli")
    });
    const cliDecodeCount = decode.mock.calls.length;
    decode.mockClear();
    const debug = await dispatchDebugCommand(
      "motion.quality.check",
      { inputPath, manifestPath, outDir: join(root, "debug") },
      { tier: "render_motion", ffmpegRunner: runner, scratchRoot: root }
    );
    const debugDecodeCount = decode.mock.calls.length;

    const expected = {
      ok: true, id: "contrast", atMs: 0, quality: { minLumaRange: 255 },
      regions: [
        { ok: true, id: "region_1", quality: { minDarkPixels: 1 } },
        { ok: true, id: "white", quality: { minBrightPixels: 1 } }
      ]
    };
    expect(cli, JSON.stringify(cli.error)).toMatchObject({ ok: true, samples: [expected] });
    expect(debug, JSON.stringify(!debug.ok && debug.error)).toMatchObject({ ok: true, result: { ok: true, samples: [expected] } });
    const [cliSample] = cli.samples as Record<string, unknown>[];
    expect(debug).toMatchObject({
      result: { samples: [{ quality: cliSample.quality, regions: cliSample.regions }] }
    });
    expect([cliDecodeCount, debugDecodeCount]).toEqual([1, 1]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCli as runCliRaw } from "./main";
import { cliDebugReceipt, tempDirs } from "./main.test-support";

const runCli = (argv: string[]) => runCliRaw(argv, { trustedLocalTier: true });

describe("CLI render receipt lifecycle", () => {
  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it.runIf(process.platform === "linux")("routes render cancel and retry debug commands through the CLI", async () => {
    await expect(runCli(["debug", "render-cancel", "--tier", "render_motion", "--receipt-id", "render-1"])).resolves.toEqual({
      ok: false,
      command: "debug.render-cancel",
      error: {
        code: "invalid_args",
        message: "motion.render.cancel requires receiptsRoot."
      },
      warnings: []
    });

    await expect(runCli(["debug", "render-retry", "--tier", "render_motion", "--receipt-id", "render-1"])).resolves.toEqual({
      ok: false,
      command: "debug.render-retry",
      error: {
        code: "invalid_args",
        message: "motion.render.retry requires receiptsRoot."
      },
      warnings: []
    });

    const tempRoot = await mkdtemp(join(tmpdir(), "shellx-motion-cli-render-lifecycle-"));
    tempDirs.push(tempRoot);
    const receiptsRoot = join(tempRoot, "receipts");
    const queued = cliDebugReceipt({
      id: "render-final-queued-cli",
      operation: "render.final",
      status: "not_run",
      packageId: "pkg_cli_lifecycle",
      lane: "ffmpeg",
      output: { path: join(tempRoot, "queued.mp4"), preset: "mp4-h264" }
    });
    const failed = cliDebugReceipt({
      id: "render-final-failed-cli",
      operation: "render.final",
      status: "failed",
      packageId: "pkg_cli_lifecycle",
      lane: "ffmpeg",
      output: { path: join(tempRoot, "failed.mp4"), preset: "mp4-h264" }
    });
    await mkdir(receiptsRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(receiptsRoot, "queued.receipt.json"), `${JSON.stringify(queued, null, 2)}\n`, "utf8");
    await writeFile(join(receiptsRoot, "failed.receipt.json"), `${JSON.stringify(failed, null, 2)}\n`, "utf8");

    const cancel = await runCli([
      "debug",
      "render-cancel",
      "--tier",
      "render_motion",
      "--receipts-root",
      receiptsRoot,
      "--receipt-id",
      "render-final-queued-cli",
      "--reason",
      "user cancelled queued export"
    ]);
    expect(cancel).toMatchObject({
      ok: true,
      command: "debug.render-cancel",
      visibleState: {
        operation: "render.cancel",
        targetReceiptId: "render-final-queued-cli",
        state: "cancelled"
      },
      result: {
        targetReceiptId: "render-final-queued-cli",
        targetState: "pending",
        state: "cancelled",
        receipt: expect.objectContaining({
          operation: "render.cancel",
          status: "passed",
          output: expect.objectContaining({ reason: "user cancelled queued export" })
        })
      }
    });

    const retry = await runCli([
      "debug",
      "render-retry",
      "--tier",
      "render_motion",
      "--receipts-root",
      receiptsRoot,
      "--receipt-id",
      "render-final-failed-cli",
      "--reason",
      "retry after transient failure"
    ]);
    expect(retry).toMatchObject({
      ok: true,
      command: "debug.render-retry",
      visibleState: {
        operation: "render.retry",
        sourceReceiptId: "render-final-failed-cli",
        state: "pending"
      },
      result: {
        sourceReceiptId: "render-final-failed-cli",
        state: "pending",
        retryAttempt: 1,
        receipt: expect.objectContaining({
          operation: "render.retry",
          status: "not_run",
          output: expect.objectContaining({ reason: "retry after transient failure", retryAttempt: 1 })
        })
      }
    });

    const cancelReceiptId = (cancel as { receiptId?: string }).receiptId;
    const retryReceiptId = (retry as { receiptId?: string }).receiptId;
    expect(cancelReceiptId).toEqual(expect.any(String));
    expect(retryReceiptId).toEqual(expect.any(String));
    const queue = await runCli(["debug", "render-queue", "--receipts-root", receiptsRoot]);
    expect(queue).toMatchObject({
      ok: true,
      command: "debug.render-queue",
      visibleState: {
        operation: "render.queue",
        actionableCount: 0,
        stateCounts: { pending: 1, running: 0, succeeded: 0, failed: 1, cancelled: 1, skipped: 0 }
      },
      result: {
        jobs: expect.arrayContaining([
          expect.objectContaining({
            receiptId: "render-final-queued-cli",
            state: "cancelled",
            availableActions: [],
            control: expect.objectContaining({ cancelReceiptId, reason: "user cancelled queued export" })
          }),
          expect.objectContaining({
            receiptId: "render-final-failed-cli",
            state: "failed",
            availableActions: []
          }),
          expect.objectContaining({
            receiptId: retryReceiptId,
            state: "pending",
            handoff: expect.objectContaining({
              schema: "shellx-motion/render-job-handoff@1",
              sourceReceiptId: "render-final-failed-cli",
              retryAttempt: 1
            }),
            availableActions: []
          })
        ])
      }
    });
  });
});

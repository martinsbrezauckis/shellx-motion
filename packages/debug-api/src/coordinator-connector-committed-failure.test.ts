import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MotionConnectorJobBindingJournal,
  MotionJobCoordinator,
  MotionJobLeaseDirectory,
  MotionJobRegistry,
  motionCapabilityCatalog
} from "@shellx-motion/core";
import { createTrustedWorkspaceAnchor, withTrustedWorkspaceAnchor } from "@shellx-motion/core/internal/trusted-host-workspace";

vi.mock("@shellx-motion/connectors", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@shellx-motion/connectors")>();
  return { ...actual, executePreparedMotionConnectorJob: vi.fn() };
});

import { executePreparedMotionConnectorJob } from "@shellx-motion/connectors";
import { submitCoordinatedConnector } from "./coordinator-connector-submit-handler.js";

const roots: string[] = [];
afterEach(async () => {
  vi.mocked(executePreparedMotionConnectorJob).mockReset();
  await Promise.all(roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true })));
});

/**
 * Poll until `predicate` holds, bounded by a wall-clock deadline and not by a number of attempts.
 *
 * The coordinator publishes the terminal state from background work (lease release, record and event
 * writes) whose latency follows machine load, while each poll is a cheap read. A budget of 100 polls
 * of about 3 ms therefore allowed roughly 0.3 s however slow the work was, so the test could fail on
 * a busy machine with the job still on its way to `failed` (seen once at 580 ms under CPU starvation;
 * an unstarved run settles in about 20 ms). The deadline sits below the package's 45 s test timeout, so
 * a genuine hang still reports the last answer seen instead of a bare timeout.
 */
async function eventually<T>(read: () => Promise<T>, predicate: (value: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (predicate(value)) return value;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs} ms waiting for committed connector terminal state; last answer: ${JSON.stringify(value)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe.runIf(process.platform === "linux")("connector coordinator committed-failure adapter", () => {
  it("forwards the normalized authenticated failure marker into the single Core lifecycle", async () => {
    const root = await mkdtemp(join(tmpdir(), "shellx-motion-connector-committed-adapter-"));
    roots.push(root);
    const callerId = "cut:connector-committed";
    const jobId = "cut:connector-committed-job";
    const jobs = new MotionJobCoordinator({
      leases: new MotionJobLeaseDirectory({ leaseRoot: join(root, "leases") }),
      records: new MotionJobRegistry({ recordRoot: join(root, "records") }),
      eventsRoot: join(root, "events")
    });
    const bindings = new MotionConnectorJobBindingJournal({ bindingRoot: join(root, "bindings") });
    const descriptor = motionCapabilityCatalog().descriptors.find((candidate) => candidate.id === "connector.template-to-cut@1");
    if (!descriptor) throw new Error("Template-to-Cut descriptor missing.");
    vi.mocked(executePreparedMotionConnectorJob).mockResolvedValueOnce({
      ok: false,
      binding: {} as never,
      committed: true,
      error: { code: "publication_commit_uncertain", message: "connector delivery may have completed", retryable: true }
    } as never);
    const anchor = await createTrustedWorkspaceAnchor(root);
    const submitted = await withTrustedWorkspaceAnchor(anchor, async () => await submitCoordinatedConnector({
      jobId,
      capabilityId: descriptor.id,
      descriptorRevision: descriptor.revision,
      descriptorFingerprint: descriptor.fingerprint,
      requestSchemaId: descriptor.request.id,
      request: { input: "input_ref", output: "output_ref" }
    }, {
      jobTrackingDisabled: false,
      callerId,
      connectorJobReferences: { async resolvePath() { throw new Error("adapter must not resolve after a normalized failure"); } },
      connectorJobBindingJournal: bindings,
      coordinator: () => jobs,
      unhandled: (error) => ({ ok: false, error: { code: "unhandled", message: String(error) }, warnings: [] })
    }));
    expect(submitted).toMatchObject({ ok: true, result: { jobId } });
    const status = await eventually(
      async () => await withTrustedWorkspaceAnchor(anchor, async () => await jobs.jobView().get({ jobId, callerId })),
      (answer) => answer.ok && answer.job.state === "failed"
    );
    expect(status).toMatchObject({ ok: true, job: { outcome: "failed", state: "failed", committed: true } });
    if (!status.ok) throw new Error("committed connector terminal unavailable");
    await expect(withTrustedWorkspaceAnchor(anchor, async () => await jobs.events({ jobId, callerId }))).resolves.toMatchObject({
      ok: true,
      value: { events: expect.arrayContaining([expect.objectContaining({ type: "failed", data: expect.objectContaining({ committed: true }) })]) }
    });
  });
});

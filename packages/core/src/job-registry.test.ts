/**
 * What a caller can still learn about a job, and when.
 *
 * These exist because the previous surface was internally coherent and externally useless: the
 * governor minted one id for the lease and a different one for the evidence, so the id a caller
 * received addressed nothing; and the lease was removed on completion, so every finished job
 * answered `job_unknown`. Both were invisible to unit tests that only ever looked at one store.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalMotionJobGovernor } from "./job-governor";
import { MotionJobLeaseDirectory } from "./job-lease";
import { MotionJobView } from "./job-view";
import { JOB_RECORD_RETENTION_MS, MotionJobRegistry, assertMotionJobId, mintMotionJobId, motionJobIdMintedAtMs } from "./job-registry";
import { endedRecord, NOW, POLICY, stores } from "./job-registry.test-support";
import { MotionHostJob, runInMotionHostJob } from "./host-job";

describe("one job id", () => {
  it("uses the same id for the live lease and the resource evidence", async () => {
    // The defect this replaces: the lease and the evidence each got their own randomUUID, so an
    // agent handed evidence.jobId could not look up the job that produced it. Nothing failed —
    // the lookup simply always answered "unknown".
    const { root, leases, records } = await stores();
    const governor = new LocalMotionJobGovernor(POLICY, { freeScratchBytes: async () => 1_000, leases, records });
    let observedLeaseId: string | undefined;

    const { evidence } = await governor.run(
      { lane: "ffmpeg", operation: "render.final", scratchRoot: join(root, "scratch"), callerId: "cut:workspace-7" },
      async ({ scratchRoot }) => {
        expect(scratchRoot).toBe(join(root, "scratch"));
        observedLeaseId = (await leases.readLiveLeases())[0]?.jobId;
      }
    );

    expect(observedLeaseId).toBeDefined();
    expect(evidence.jobId).toBe(observedLeaseId);
  });

  it("honours an id the caller chose, so a host holds the handle before the work starts", async () => {
    const { leases, records, view } = await stores();

    // The host names the job before anything runs. This is Motion's answer to learning a job id
    // before the work finishes: the handle exists first, so there is nothing to hand back.
    const job = await MotionHostJob.begin({
      jobId: "cut:render-42", callerId: "cut:workspace-7", lane: "browser", operation: "render.final", leases, records
    });
    expect(job.jobId).toBe("cut:render-42");
    // Queryable from the instant it is named — as `pending`, because no governed work has been
    // admitted yet. That is the point: the handle exists before the work does.
    await expect(view.get({ jobId: "cut:render-42", callerId: "cut:workspace-7" }))
      .resolves.toMatchObject({ ok: true, job: { jobId: "cut:render-42", state: "pending" } });

    await job.succeeded({ receiptPath: "/receipts/render-42.json" });

    await expect(view.get({ jobId: "cut:render-42", callerId: "cut:workspace-7" }))
      .resolves.toMatchObject({ ok: true, job: { jobId: "cut:render-42", state: "succeeded", receiptPath: "/receipts/render-42.json" } });
  });

  it("refuses an id that would not survive a round trip through a filename", async () => {
    // Sanitizing instead of rejecting would let "a/b" and "a-b" collapse onto one record file and
    // silently overwrite each other's evidence.
    expect(() => assertMotionJobId("cut/render-1")).toThrow(/Motion job id/);
    expect(() => assertMotionJobId("")).toThrow(/Motion job id/);
    expect(() => assertMotionJobId("x".repeat(129))).toThrow(/Motion job id/);
    expect(assertMotionJobId("cut:render_1.a-b")).toBe("cut:render_1.a-b");
  });

  it("carries its mint time in the id, which is what makes expiry knowable", () => {
    const mintedAtMs = 1_700_000_000_000;
    expect(motionJobIdMintedAtMs(mintMotionJobId(mintedAtMs))).toBe(mintedAtMs);
    // A caller-supplied id genuinely has no time in it, and guessing one would produce a confident
    // "expired" for a job that never existed.
    expect(motionJobIdMintedAtMs("cut:render-42")).toBeNull();
  });
});

describe("a job stays answerable after it ends", () => {
  it("answers a finished job from the record once its lease is gone", async () => {
    const { leases, records, view } = await stores();

    const job = await MotionHostJob.begin({ callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", leases, records });
    await job.succeeded();

    // The lease is deliberately gone: a finished job must not hold a slot.
    expect(await leases.readLiveLeases()).toHaveLength(0);
    const answer = await view.get({ jobId: job.jobId, callerId: "cut:workspace-7" });
    expect(answer).toMatchObject({ ok: true, job: { lifecycle: "ended", outcome: "succeeded", state: "succeeded" } });
  });

  it("records a job that failed, with the code a caller branches on", async () => {
    // A queue-full rejection is a real answer. Reporting it as job_unknown is indistinguishable
    // from a typo, and sends the caller looking for a mistake it did not make.
    const { leases, records, view } = await stores();
    const job = await MotionHostJob.begin({
      jobId: "cut:rejected-1", callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", leases, records
    });

    await job.failed({ error: { code: "job_queue_full", message: "Motion job queue is full.", retryable: true } });

    const answer = await view.get({ jobId: "cut:rejected-1", callerId: "cut:workspace-7" });
    expect(answer).toMatchObject({ ok: true, job: { state: "failed", error: { code: "job_queue_full", retryable: true } } });
  });

  it("proves nothing ran by omitting startedAt on a skipped job", async () => {
    const { leases, records, view } = await stores();
    const job = await MotionHostJob.begin({
      jobId: "cut:skipped-1", callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", leases, records
    });

    await job.skipped({ skip: { code: "already_satisfied" } });

    const answer = await view.get({ jobId: "cut:skipped-1", callerId: "cut:workspace-7" });
    expect(answer).toMatchObject({ ok: true, job: { state: "skipped", skip: { code: "already_satisfied" } } });
    // A resumed batch reporting 97 skipped rows as failures is how a working resume looks broken.
    expect((answer as { job: { startedAtMs?: number } }).job.startedAtMs).toBeUndefined();
  });

  it("reports a cancelled job as cancelled and never attaches an error to it", async () => {
    // The load-bearing invariant of the contract: a retry policy of `if (job.error?.retryable)`
    // must be structurally incapable of restarting something a human stopped.
    const { leases, records, view } = await stores();
    const job = await MotionHostJob.begin({
      jobId: "cut:cancelled-1", callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", leases, records
    });

    await job.cancelled({ cancellation: { requestedBy: "cut:workspace-7", reason: "user pressed stop" } });

    const answer = await view.get({ jobId: "cut:cancelled-1", callerId: "cut:workspace-7" });
    expect(answer).toMatchObject({
      ok: true,
      job: { state: "cancelled", outcome: "cancelled", cancellation: { requestedBy: "cut:workspace-7", reason: "user pressed stop" } }
    });
    expect((answer as { job: { error?: unknown } }).job.error).toBeUndefined();
  });

  it("separates an expired job from one that never existed", async () => {
    const clock = { now: 10 * JOB_RECORD_RETENTION_MS };
    const { records, view } = await stores(clock);
    const longAgo = mintMotionJobId(clock.now - JOB_RECORD_RETENTION_MS - 1);
    const recent = mintMotionJobId(clock.now - 1_000);

    // Neither is on disk. The id's own timestamp is what separates the two answers, and the two
    // answers demand opposite responses: fall back to receipts, versus stop and re-read the id.
    await expect(view.get({ jobId: longAgo, callerId: "cut:workspace-7" })).resolves.toEqual({ ok: false, code: "job_expired" });
    await expect(view.get({ jobId: recent, callerId: "cut:workspace-7" })).resolves.toEqual({ ok: false, code: "job_unknown" });
  });

  it("keeps the deprecated positional amend API for exactly one owner-qualified record", async () => {
    const { records, view } = await stores();
    const jobId = "cut:legacy-amend";
    await records.record(endedRecord({ jobId, callerId: "cut:workspace-7" }));

    await records.amend(jobId, { receiptPath: "/receipts/legacy-amend.json" });
    await expect(view.get({ jobId, callerId: "cut:workspace-7" })).resolves.toMatchObject({
      ok: true, job: { receiptPath: "/receipts/legacy-amend.json" }
    });

    await records.record(endedRecord({ jobId, callerId: "design-studio:main", endedAtMs: NOW - 500 }));
    await records.amend(jobId, { warnings: ["must not cross owner boundary"] });
    await expect(view.get({ jobId, callerId: "cut:workspace-7" })).resolves.toMatchObject({ ok: true, job: { warnings: [] } });
    await expect(view.get({ jobId, callerId: "design-studio:main" })).resolves.toMatchObject({ ok: true, job: { warnings: [] } });
  });
});

describe("visibility survives the job", () => {
  it("keeps another host's finished work invisible", async () => {
    const { records, view } = await stores();
    await records.record(endedRecord({ jobId: "cut:render-1", callerId: "cut:workspace-7" }));

    await expect(view.get({ jobId: "cut:render-1", callerId: "design-studio:main" }))
      .resolves.toEqual({ ok: false, code: "job_not_visible" });
    await expect(view.list({ callerId: "design-studio:main" })).resolves.toEqual([]);
  });

  it("lets an explicitly granted operator scope read across callers", async () => {
    const { records, view } = await stores();
    await records.record(endedRecord({ jobId: "cut:render-1", callerId: "cut:workspace-7" }));
    await records.record(endedRecord({ jobId: "ds:render-1", callerId: "design-studio:main", endedAtMs: NOW - 500 }));

    const all = await view.list({ callerId: "operator", scope: "all" });
    expect(all.map((job) => job.jobId)).toEqual(["ds:render-1", "cut:render-1"]);
  });

  it("does not let a denied live job leak once it finishes", async () => {
    // Falling through from job_not_visible to the record store would let a caller learn the
    // outcome of a job it was refused, simply by waiting for it to end.
    const { leases, records, view } = await stores();
    await leases.announce({ jobId: "cut:render-1", lane: "ffmpeg", operation: "render.final", callerId: "cut:workspace-7", visibility: "host", admitted: true });
    await records.record(endedRecord({ jobId: "cut:render-1", callerId: "cut:workspace-7" }));

    await expect(view.get({ jobId: "cut:render-1", callerId: "design-studio:main" }))
      .resolves.toEqual({ ok: false, code: "job_not_visible" });
  });
});

describe("live and ended read as one list", () => {
  it("reports an unadmitted job as pending, and never claims it started", async () => {
    // The mapping that keeps a "rendering..." message from being a lie. A host job is announced
    // admitted today, so this shape is not yet produced by the render path — but `pending` is a
    // frozen part of the contract and the projection has to be right before anything emits it.
    const { leases, view } = await stores();
    await leases.announce({ jobId: "cut:queued-1", lane: "ffmpeg", operation: "render.final", callerId: "cut:workspace-7", visibility: "host" });

    const answer = await view.get({ jobId: "cut:queued-1", callerId: "cut:workspace-7" });
    expect(answer).toMatchObject({ ok: true, job: { lifecycle: "pending", state: "pending", outcome: null } });
    // The absence of startedAt is the machine-checkable proof that nothing has begun.
    expect((answer as { job: { startedAtMs?: number } }).job.startedAtMs).toBeUndefined();
  });

  it("waits as pending until its work is actually admitted, then reports running", async () => {
    // The gap this closes: a host job used to report "running" from the moment it was accepted, so
    // a caller queued behind a busy machine was told "rendering..." while nothing was produced.
    // What queues is the governed operation, so the host job now follows it.
    const { root, leases, records, view } = await stores();
    const governor = new LocalMotionJobGovernor(POLICY, { freeScratchBytes: async () => 1_000, leases, records: null });

    const job = await MotionHostJob.begin({
      jobId: "cut:live-1", callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", leases, records
    });

    // Accepted, nothing admitted yet: waiting, and honest about it.
    await expect(view.get({ jobId: "cut:live-1", callerId: "cut:workspace-7" })).resolves.toMatchObject({
      ok: true, job: { lifecycle: "pending", state: "pending" }
    });
    // pending must never claim a start time — that absence is the machine-checkable proof.
    const waiting = await view.get({ jobId: "cut:live-1", callerId: "cut:workspace-7" });
    expect((waiting as { job: { startedAtMs?: number } }).job.startedAtMs).toBeUndefined();

    let observedWhileWorking;
    await runInMotionHostJob(job, () => governor.run(
      { lane: "ffmpeg", operation: "ffmpeg.render", scratchRoot: join(root, "scratch"), callerId: "cut:workspace-7" },
      async () => { observedWhileWorking = await view.get({ jobId: "cut:live-1", callerId: "cut:workspace-7" }); }
    ));

    // Promoted the moment the governed operation held real capacity.
    expect(observedWhileWorking).toMatchObject({
      ok: true, job: { lifecycle: "running", state: "running", startedAtMs: expect.any(Number), pollAfterMs: expect.any(Number) }
    });
    await job.succeeded();
  });

  it("records no start time for a job that never got off the queue", async () => {
    // A job that failed while still waiting genuinely never ran. Reporting a startedAt for it would
    // make "it was queued the whole time" indistinguishable from "it ran and broke".
    const { leases, records, view } = await stores();
    const job = await MotionHostJob.begin({
      jobId: "cut:starved", callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", leases, records
    });

    await job.failed({ error: { code: "job_queue_timeout", message: "waited past the deadline", retryable: true } });

    const answer = await view.get({ jobId: "cut:starved", callerId: "cut:workspace-7" });
    expect(answer).toMatchObject({ ok: true, job: { state: "failed", error: { code: "job_queue_timeout" } } });
    expect((answer as { job: { startedAtMs?: number } }).job.startedAtMs).toBeUndefined();
    // The whole life of the job was queue wait.
    expect((answer as { job: { queueWaitMs: number } }).job.queueWaitMs).toBeGreaterThanOrEqual(0);
  });

  it("keeps cancelled terminal records readable after bounded detail canonicalization", async () => {
    const { root, leases, records } = await stores();
    const job = await MotionHostJob.begin({
      jobId: "cut:canonical-cancel-detail", callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", leases, records
    });
    const warnings = Array.from({ length: 65 }, (_, index) => `renderer warning ${index}`);

    await job.cancelled({
      cancellation: { requestedBy: "cut:workspace-7", reason: "line one\nline two" },
      warnings
    });

    const restartedView = new MotionJobView({ leases: new MotionJobLeaseDirectory({ leaseRoot: join(root, "leases") }), records: new MotionJobRegistry({ recordRoot: join(root, "records") }) });
    await expect(restartedView.get({ jobId: "cut:canonical-cancel-detail", callerId: "cut:workspace-7" })).resolves.toMatchObject({
      ok: true,
      job: {
        state: "cancelled",
        cancellation: { requestedBy: "cut:workspace-7" },
        warnings: warnings.slice(0, 64)
      }
    });
  });

  it("never lets a host job consume rendering capacity", async () => {
    // A host job is a reporting record for work a caller asked for; the governed operations it
    // performs are the things that need slots. Counting the record itself would let a progress
    // entry block the very render it describes — which is exactly what happened: two host jobs
    // filled a cap of two and every real render waited out its queue deadline.
    const { leases, records } = await stores();
    const first = await MotionHostJob.begin({ jobId: "host-1", callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", leases, records });
    const second = await MotionHostJob.begin({ jobId: "host-2", callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", leases, records });

    const claim = await leases.claim({ jobId: "work-1", lane: "ffmpeg", operation: "ffmpeg.render", limit: 2, callerId: "cut:workspace-7" });

    expect(claim.admitted).toBe(true);
    await Promise.all([first.succeeded(), second.succeeded()]);
  });

  it("lists live work first, then finished work newest first", async () => {
    const { leases, records, view } = await stores();
    await leases.announce({ jobId: "live-1", lane: "ffmpeg", operation: "render.final", callerId: "cut:workspace-7", visibility: "host" });
    await records.record(endedRecord({ jobId: "old-1", endedAtMs: NOW - 9_000 }));
    await records.record(endedRecord({ jobId: "new-1", endedAtMs: NOW - 1_000 }));

    const jobs = await view.list({ callerId: "cut:workspace-7" });

    expect(jobs.map((job) => job.jobId)).toEqual(["live-1", "new-1", "old-1"]);
  });

  it("shows a job that is live again under a reused id exactly once", async () => {
    const { leases, records, view } = await stores();
    await records.record(endedRecord({ jobId: "cut:render-1" }));
    await leases.announce({ jobId: "cut:render-1", lane: "ffmpeg", operation: "render.final", callerId: "cut:workspace-7", visibility: "host" });

    const jobs = await view.list({ callerId: "cut:workspace-7" });

    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ jobId: "cut:render-1", lifecycle: "pending" });
  });

  it("does not dedupe a live caller's id against another caller's terminal id", async () => {
    const { leases, records, view } = await stores();
    const jobId = "host:shared-external-id";
    await records.record(endedRecord({ jobId, callerId: "cut:workspace-7" }));
    await leases.announce({ jobId, lane: "ffmpeg", operation: "render.final", callerId: "design-studio:main", visibility: "host" });

    await expect(view.get({ jobId, callerId: "cut:workspace-7" })).resolves.toMatchObject({ ok: true, job: { lifecycle: "ended", callerId: "cut:workspace-7" } });
    const jobs = await view.list({ callerId: "operator", scope: "all" });
    expect(jobs.filter((job) => job.jobId === jobId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ lifecycle: "pending", callerId: "design-studio:main" }),
      expect.objectContaining({ lifecycle: "ended", callerId: "cut:workspace-7" })
    ]));
  });
});

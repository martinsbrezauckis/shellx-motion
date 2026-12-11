import { mkdir, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalMotionJobGovernor } from "./job-governor";
import { JOB_RECORD_RETENTION_COUNT, JOB_RECORD_RETENTION_MS, MotionJobRegistry } from "./job-registry";
import { endedRecord, NOW, POLICY, registryTestRoot, stores } from "./job-registry.test-support";
import { motionJobFileKey } from "./job-id-file";
import { writeMotionJobRecord } from "./job-registry-storage";

describe("a poll never catches a job mid-write", () => {
  it("keeps answering while the lease is heartbeated underneath it", async () => {
    // Found by running a real 15s render and polling it every 3 seconds: two polls reported the job
    // missing. `writeFile` truncates before it fills, so a reader can catch an empty file — and an
    // unparseable lease is treated as corrupt and DELETED, so a torn read did not merely blip, it
    // destroyed the lease and dropped the job's slot. Writes are a temp file plus a rename now.
    const { leases, records, view } = await stores();
    const run = await leases.announce({
      jobId: "cut:hammered", callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", visibility: "host"
    });
    expect(run).not.toBeNull();

    // Heartbeat continuously while reading continuously. Without atomic writes this loses the job.
    let writing = true;
    const writer = (async () => {
      while (writing) await leases.heartbeat(run!);
    })();
    const answers = [];
    // Windows ACL verification makes each read costly; 64 reads still race continuous heartbeats within the 45-second timeout.
    const readAttempts = process.platform === "win32" ? 64 : 400;
    for (let attempt = 0; attempt < readAttempts; attempt += 1) {
      answers.push(await view.get({ jobId: "cut:hammered", callerId: "cut:workspace-7" }));
    }
    writing = false;
    await writer;

    expect(answers.every((answer) => answer.ok)).toBe(true);
    await leases.release(run!);
  }, 45_000);

  it("leaves no temp files behind for a reader to mistake for a job", async () => {
    const { leases, records, root, view } = await stores();
    const run = await leases.announce({
      jobId: "cut:tidy", callerId: "cut:workspace-7", lane: "ffmpeg", operation: "render.final", visibility: "host"
    });
    expect(run).not.toBeNull();
    await leases.heartbeat(run!);

    expect((await readdir(join(root, "leases"))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(await view.list({ callerId: "cut:workspace-7" })).toHaveLength(1);
    await leases.release(run!);
  });
});

describe("retention", () => {
  it("hides records past the age bound without deleting them", async () => {
    const clock = { now: 10 * JOB_RECORD_RETENTION_MS };
    const { records, root } = await stores(clock);
    await records.record(endedRecord({ jobId: "fresh", endedAtMs: clock.now - 1_000 }));
    await records.record(endedRecord({ jobId: "aged", endedAtMs: clock.now - JOB_RECORD_RETENTION_MS - 1 }));

    expect(await readdir(join(root, "records"))).toHaveLength(2);
    await expect(records.read({ jobId: "aged", callerId: "cut:workspace-7" })).resolves.toEqual({ ok: false, code: "job_unknown" });
    expect((await records.list({ callerId: "cut:workspace-7" })).map((job) => job.jobId)).toEqual(["fresh"]);
  });

  it("hides the oldest records past the count bound without deleting them on a new terminal write", async () => {
    const clock = { now: 1_000_000 };
    const { records, root } = await stores(clock);
    const recordRoot = join(root, "records");
    // Seed the retained bound without asking the high-level record path to rescan the growing
    // directory after every fixture write. The one public write below is the behavior under test:
    // crossing the bound hides exactly the oldest record without unlinking it.
    for (let index = 0; index < JOB_RECORD_RETENTION_COUNT; index += 1) {
      await writeMotionJobRecord(recordRoot, endedRecord({
        jobId: `job-${index}`,
        endedAtMs: clock.now - (JOB_RECORD_RETENTION_COUNT - index)
      }));
    }
    await records.record(endedRecord({ jobId: `job-${JOB_RECORD_RETENTION_COUNT}`, endedAtMs: clock.now }));

    const kept = await records.list({ callerId: "cut:workspace-7" });

    expect(kept).toHaveLength(JOB_RECORD_RETENTION_COUNT);
    expect(kept.some((job) => job.jobId === "job-0")).toBe(false);
    expect(kept.some((job) => job.jobId === `job-${JOB_RECORD_RETENTION_COUNT}`)).toBe(true);
    expect(await readdir(recordRoot)).toHaveLength(JOB_RECORD_RETENTION_COUNT + 1);
  }, 45_000);

  it("applies the count bound per authenticated owner without deleting a quiet caller's records", async () => {
    const clock = { now: 2_000_000 };
    const root = await registryTestRoot();
    const recordRoot = join(root, "records");
    const quiet = endedRecord({ jobId: "quiet-only", callerId: "quiet:workspace", endedAtMs: clock.now - 10_000 });
    await writeMotionJobRecord(recordRoot, quiet);
    for (let index = 0; index <= JOB_RECORD_RETENTION_COUNT; index += 1) {
      await writeMotionJobRecord(recordRoot, endedRecord({
        jobId: `noisy-${index}`,
        callerId: "noisy:workspace",
        endedAtMs: clock.now - (JOB_RECORD_RETENTION_COUNT - index)
      }));
    }

    const records = new MotionJobRegistry({ recordRoot, now: () => clock.now });
    await expect(records.read({ jobId: quiet.jobId, callerId: quiet.callerId }))
      .resolves.toMatchObject({ ok: true, record: { callerId: "quiet:workspace" } });
    expect((await records.list({ callerId: "noisy:workspace" })).length).toBe(JOB_RECORD_RETENTION_COUNT);
    expect(await readdir(recordRoot)).toHaveLength(JOB_RECORD_RETENTION_COUNT + 2);
  }, 45_000);

  it.skipIf(process.platform === "win32")("creates terminal state with private directory and file modes", async () => {
    const { records, root } = await stores();
    await records.record(endedRecord({ jobId: "private-record" }));
    const recordRoot = join(root, "records");
    const [recordFile] = await readdir(recordRoot);

    expect((await stat(recordRoot)).mode & 0o777).toBe(0o700);
    expect((await stat(join(recordRoot, recordFile!))).mode & 0o777).toBe(0o600);
  });

  it("keeps rendering when the record store cannot be written", async () => {
    // Recording is observability layered over rendering. A host with an unwritable runtime
    // directory must still be able to render; it simply cannot report afterwards.
    const { leases, root } = await stores();
    // A directory path whose parent is a regular file fails with ENOTDIR on every platform, which
    // a permission-based path does not (root, and Windows, disagree).
    const blocker = join(root, "not-a-directory");
    await writeFile(blocker, "");
    const governor = new LocalMotionJobGovernor(POLICY, {
      freeScratchBytes: async () => 1_000,
      leases,
      records: new MotionJobRegistry({ recordRoot: join(blocker, "records") })
    });

    await expect(governor.run(
      { lane: "ffmpeg", operation: "render.final", scratchRoot: join(root, "scratch") },
      async () => "rendered"
    )).resolves.toMatchObject({ value: "rendered" });
  });
});

/**
 * One caller's terminal record must survive another caller's write.
 *
 * Record filenames once folded disallowed
 * characters to `-`, and `removeOtherFilesFor` prefix-deleted on that folded name without reading
 * what it was deleting. So caller B finishing `a-b` erased caller A's record of `a:b`. A's render
 * had genuinely succeeded, and every later query answered `job_unknown` — the precise outcome this
 * module's own header says makes a caller conclude Motion lost its work.
 *
 * `findRecord` already verified contents on the read path. The write path did not, and only one of
 * the two being careful is what made this reachable.
 */
describe("terminal records of colliding job ids", () => {
  it("names terminal state by the caller and external id together without exposing the caller in paths", async () => {
    const { records, root } = await stores();
    const jobId = "host:shared-external-id";
    const ownerA = "cut:workspace-a";
    const ownerB = "design-studio:workspace-b";

    await records.record(endedRecord({ jobId, callerId: ownerA, outcome: "failed", endedAtMs: NOW - 3_000 }));
    await records.record(endedRecord({ jobId, callerId: ownerB, outcome: "succeeded", endedAtMs: NOW - 2_000 }));

    await expect(records.read({ jobId, callerId: ownerA })).resolves.toMatchObject({ ok: true, record: { callerId: ownerA, outcome: "failed" } });
    await expect(records.read({ jobId, callerId: ownerB })).resolves.toMatchObject({ ok: true, record: { callerId: ownerB, outcome: "succeeded" } });
    expect((await records.list({ callerId: "operator", scope: "all" })).filter((record) => record.jobId === jobId)).toHaveLength(2);

    // A reused id preserves this owner's prior terminal state; current queries resolve the newest
    // owner-qualified record without exposing the other owner's state.
    await records.record(endedRecord({ jobId, callerId: ownerA, outcome: "succeeded", endedAtMs: NOW - 1_000 }));
    await expect(records.read({ jobId, callerId: ownerA })).resolves.toMatchObject({ ok: true, record: { outcome: "succeeded" } });
    await expect(records.read({ jobId, callerId: ownerB })).resolves.toMatchObject({ ok: true, record: { outcome: "succeeded", callerId: ownerB } });
    const files = await readdir(join(root, "records"));
    expect(files).toHaveLength(3);
    expect(files.some((name) => name.includes(ownerA) || name.includes(ownerB))).toBe(false);
  });

  it("reads a legacy terminal record only for its stored owner", async () => {
    const { records, root } = await stores();
    const jobId = "legacy:shared-id";
    const callerId = "cut:legacy-owner";
    const record = endedRecord({ jobId, callerId, endedAtMs: NOW - 1_000 });
    const recordRoot = join(root, "records");
    await mkdir(recordRoot, { recursive: true, mode: 0o700 });
    await writeFile(join(recordRoot, `${motionJobFileKey(jobId)}--${record.endedAtMs}.job.json`), `${JSON.stringify(record)}\n`, { mode: 0o600 });

    await expect(records.read({ jobId, callerId })).resolves.toMatchObject({ ok: true, record: { callerId } });
    await expect(records.read({ jobId, callerId: "design-studio:other" })).resolves.toEqual({ ok: false, code: "job_unknown" });
    await expect(records.read({ jobId, callerId: "design-studio:other", scope: "all" })).resolves.toEqual({ ok: false, code: "job_unknown" });
  });

  it("does not delete another caller's record when ids fold to the same filename", async () => {
    const { records } = await stores();
    await records.record(endedRecord({ jobId: "a:b", callerId: "A", outcome: "succeeded" }));
    await records.record(endedRecord({ jobId: "a-b", callerId: "B", outcome: "succeeded" }));

    const first = await records.read({ jobId: "a:b", callerId: "A" });
    const second = await records.read({ jobId: "a-b", callerId: "B" });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(first.ok && first.record.callerId).toBe("A");
    expect(second.ok && second.record.callerId).toBe("B");
  });

  it("keeps a job's own earlier record when it is rewritten while resolving the newest one", async () => {
    const { records, root } = await stores();
    await records.record(endedRecord({ jobId: "same", callerId: "A", outcome: "failed", endedAtMs: NOW - 2_000 }));
    await records.record(endedRecord({ jobId: "same", callerId: "A", outcome: "succeeded", endedAtMs: NOW - 1_000 }));

    const files = await readdir(join(root, "records"));
    expect(files.length).toBe(2);
    const answer = await records.read({ jobId: "same", callerId: "A" });
    expect(answer.ok && answer.record.outcome).toBe("succeeded");
  });
});

import { execFileSync } from "node:child_process";
import { copyFile, link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { motionJobFileKey } from "./job-id-file";
import { MotionJobLeaseDirectory } from "./job-lease";
import { LEASE_RECORD_UNSETTLED, MAX_MOTION_JOB_LEASE_RECORD_BYTES, MotionJobLeaseRunStorage, readMotionJobLeaseRecord } from "./job-lease-run-storage";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("persisted job lease boundary", () => {
  it("projects a complete validated record and supplies only the legacy owner default", async () => {
    const path = await leasePath();
    await writeFile(path, JSON.stringify({
      ...validLease(),
      unexpected: "not projected",
      cancelRequested: { requestedBy: "caller-a", requestedAtMs: 1_001, reason: "stop", ignored: true }
    }));

    expect(await readMotionJobLeaseRecord(path, "unattributed")).toEqual({
      ...validLease(),
      callerId: "unattributed",
      cancelRequested: { requestedBy: "caller-a", requestedAtMs: 1_001, reason: "stop" }
    });
  });

  it("rejects incomplete, nonfinite, unsafe and invalid-enum persisted records", async () => {
    const invalidRecords = [
      without(validLease(), "lane"),
      without(validLease(), "operation"),
      { ...validLease(), pid: 1.5 },
      { ...validLease(), startedAtMs: Number.MAX_SAFE_INTEGER + 1 },
      { ...validLease(), heartbeatAtMs: Number.NaN },
      { ...validLease(), admittedAtMs: Number.POSITIVE_INFINITY },
      without(validLease(), "admittedAtMs"),
      { ...validLease(), admitted: false },
      { ...validLease(), visibility: "everyone" },
      { ...validLease(), admitted: "yes" },
      { ...validLease(), cancelRequested: null },
      { ...validLease(), cancelRequested: { requestedBy: "caller-a", requestedAtMs: -1 } },
      { ...validLease(), planFingerprint: "not-a-sha256" }
    ];

    for (const [index, record] of invalidRecords.entries()) {
      const path = await leasePath(index);
      await writeFile(path, JSON.stringify(record));
      expect(await readMotionJobLeaseRecord(path, "unattributed")).toBeNull();
    }
  });

  // A FIFO with no writer used to block the read forever (and with it a promoted claim's verification).
  it.skipIf(process.platform === "win32")("refuses a FIFO at once instead of waiting for a writer", async () => {
    const path = await leasePath();
    execFileSync("mkfifo", [path]);

    const started = Date.now();
    expect(await readMotionJobLeaseRecord(path, "unattributed")).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it.skipIf(process.platform === "win32")("does not follow a symbolic link to an otherwise valid record", async () => {
    const target = await leasePath(1);
    await writeFile(target, JSON.stringify(validLease()));
    const path = await leasePath(2);
    await symlink(target, path);

    expect(await readMotionJobLeaseRecord(target, "unattributed")).not.toBeNull();
    expect(await readMotionJobLeaseRecord(path, "unattributed")).toBeNull();
  });

  it("refuses a record larger than the byte cap without parsing it", async () => {
    const path = await leasePath();
    await writeFile(path, JSON.stringify({ ...validLease(), padding: "x".repeat(MAX_MOTION_JOB_LEASE_RECORD_BYTES) }));

    expect(await readMotionJobLeaseRecord(path, "unattributed")).toBeNull();
  });

  it("retains only a valid optional V1 plan fingerprint", async () => {
    const path = await leasePath();
    const planFingerprint = "a".repeat(64);
    await writeFile(path, JSON.stringify({ ...validLease(), planFingerprint }));

    await expect(readMotionJobLeaseRecord(path, "unattributed")).resolves.toEqual({
      ...validLease(), callerId: "unattributed", planFingerprint
    });
  });
});

/**
 * A record counts only under the one root entry name its own identity produces.
 *
 * Every Motion process of the user can add entries to the lease root. Linking or copying a genuine
 * holder's record under a second name used to make every snapshot count that holder twice, which
 * refuses a free slot to everyone else.
 */
describe("lease root enumeration binds each record to its entry", () => {
  it("does not count a holder's record a second time under another directory or flat name", async () => {
    const { root, view } = await leaseView();
    const run = await view.announce({ jobId: "job-holder", lane: "ffmpeg", operation: "render.final", admitted: true });
    expect(run).not.toBeNull();
    const [holderEntry] = await readdir(root);
    const holderRecord = join(root, holderEntry!, "lease.json");
    await mkdir(join(root, "copy.lease"), { mode: 0o700 });
    await link(holderRecord, join(root, "copy.lease", "lease.json"));
    // The flat name an older build would have used for this job id; a per-run record never lives there.
    await link(holderRecord, join(root, `${motionJobFileKey("job-holder")}.lease.json`));

    expect((await view.readLiveLeases()).map((entry) => entry.jobId)).toEqual(["job-holder"]);
    // Neither copy is counted, and neither is deleted: a valid live record under another name is
    // skipped (it may belong to a running older build), and only invalid, abandoned or wrong-kind
    // entries are removed.
    expect((await readdir(root)).sort()).toEqual([holderEntry!, "copy.lease", `${motionJobFileKey("job-holder")}.lease.json`].sort());
    expect(await readMotionJobLeaseRecord(holderRecord, "unattributed")).toMatchObject({ jobId: "job-holder", runNonce: run!.runNonce });
  });

  it("keeps counting a flat legacy record under its own name, and only there", async () => {
    const { root, view } = await leaseView();
    const legacy = { ...validLease(), jobId: "job-legacy", runNonce: undefined, heartbeatAtMs: 1_000 };
    const honest = join(root, `${motionJobFileKey("job-legacy")}.lease.json`);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await writeFile(honest, JSON.stringify(legacy), { mode: 0o600 });
    await copyFile(honest, join(root, "other-name.lease.json"));

    expect((await view.readLiveLeases()).map((entry) => entry.jobId)).toEqual(["job-legacy"]);
    expect((await readdir(root)).sort()).toEqual([`${motionJobFileKey("job-legacy")}.lease.json`, "other-name.lease.json"].sort());
  });

  it("keeps a live record under a name that is not its own, without counting it, until it is abandoned", async () => {
    const { root, view } = await leaseView();
    await mkdir(join(root, "old-folded-name.lease"), { recursive: true, mode: 0o700 });
    await writeFile(join(root, "old-folded-name.lease", "lease.json"), JSON.stringify({ ...validLease(), jobId: "job-older-build" }), { mode: 0o600 });

    expect(await view.readLiveLeases()).toEqual([]);
    expect(await readdir(root)).toEqual(["old-folded-name.lease"]);

    // Once its writer is gone the record is abandoned and removed like any other.
    const reaper = new MotionJobLeaseDirectory({ leaseRoot: root, pid: 4243, now: () => 1_000, isProcessAlive: () => false });
    expect(await reaper.readLiveLeases()).toEqual([]);
    expect(await readdir(root)).toEqual([]);
  });

  it("leaves a record that kept changing while it was read for the next scan instead of deleting it", async () => {
    const { root } = await leaseView();
    const storage = new MotionJobLeaseRunStorage(root, 4244);
    await storage.assertCurrent();
    await mkdir(join(root, "busy.lease"), { mode: 0o700 });
    await writeFile(join(root, "busy.lease", "lease.json"), JSON.stringify(validLease()), { mode: 0o600 });

    expect(await storage.readLive(async () => LEASE_RECORD_UNSETTLED, () => false)).toEqual([]);
    expect(await readdir(root)).toEqual(["busy.lease"]);
  });
});

async function leaseView(): Promise<{ root: string; view: MotionJobLeaseDirectory }> {
  const parent = await mkdtemp(join(tmpdir(), "shellx-motion-job-lease-entries-"));
  roots.push(parent);
  const root = join(parent, "leases");
  return { root, view: new MotionJobLeaseDirectory({ leaseRoot: root, pid: 4242, now: () => 1_000, isProcessAlive: () => true }) };
}

function validLease() {
  return {
    schema: "shellx-motion/job-lease@1",
    jobId: "job-a",
    runNonce: "12345678-abcd",
    pid: 123,
    lane: "ffmpeg",
    operation: "render.final",
    visibility: "host",
    startedAtMs: 1_000,
    admittedAtMs: 1_000,
    heartbeatAtMs: 1_001,
    admitted: true
  };
}

function without(value: ReturnType<typeof validLease>, key: keyof ReturnType<typeof validLease>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([entryKey]) => entryKey !== key));
}

async function leasePath(index = 0): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-job-lease-boundary-"));
  roots.push(root);
  return join(root, `lease-${index}.json`);
}

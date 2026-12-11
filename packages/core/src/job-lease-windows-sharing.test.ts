import { lstat, mkdtemp, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  LEASE_RECORD_UNSETTLED,
  MotionJobLeaseRunStorage,
  readMotionJobLeaseRecordSettling,
  writeMotionJobLeaseJsonAtomic
} from "./job-lease-run-storage";

const host = vi.hoisted(() => ({ platform: "win32" as NodeJS.Platform }));

vi.mock("node:process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:process")>();
  return { ...actual, get platform() { return host.platform; } };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, lstat: vi.fn(actual.lstat), open: vi.fn(actual.open), rename: vi.fn(actual.rename) };
});

vi.mock("node:timers/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:timers/promises")>();
  return { ...actual, setTimeout: vi.fn(async () => {}) };
});

const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
const roots: string[] = [];

afterEach(async () => {
  host.platform = "win32";
  vi.resetAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("replacing a lease record", () => {
  it.each(["EPERM", "EACCES", "EBUSY"])("retries Windows %s twice and publishes the update", async (code) => {
    const path = await leaseFile();
    vi.mocked(rename).mockRejectedValueOnce(fsError(code)).mockRejectedValueOnce(fsError(code));

    await writeMotionJobLeaseJsonAtomic(path, { updated: true }, process.pid);

    expect(rename).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    await expect(fs.readFile(path, "utf8")).resolves.toBe('{"updated":true}\n');
    await expect(readdir(dirname(path))).resolves.toEqual(["lease.json"]);
  });

  it("bounds retries for persistent Windows EPERM and rethrows the first error", async () => {
    const path = await leaseFile();
    const original = fsError("EPERM");
    vi.mocked(rename).mockRejectedValueOnce(original).mockRejectedValue(fsError("EPERM"));

    await expect(writeMotionJobLeaseJsonAtomic(path, { updated: true }, process.pid)).rejects.toBe(original);

    const delays = vi.mocked(sleep).mock.calls.map(([ms]) => ms ?? 0);
    expect(delays).toEqual([10, 20, 40, 80, 160, 320]);
    expect(delays.reduce((total, ms) => total + ms, 0)).toBeLessThanOrEqual(1_000);
    expect(rename).toHaveBeenCalledTimes(delays.length + 1);
    await expect(fs.readFile(path, "utf8")).resolves.toBe("{}");
    await expect(readdir(dirname(path))).resolves.toEqual(["lease.json"]);
  });

  it.each([
    ["linux", "EPERM"],
    ["darwin", "EPERM"],
    ["win32", "ENOENT"]
  ] as const)("fails immediately on %s with %s", async (platform, code) => {
    host.platform = platform;
    const path = await leaseFile();
    const original = fsError(code);
    vi.mocked(rename).mockRejectedValueOnce(original);

    await expect(writeMotionJobLeaseJsonAtomic(path, {}, process.pid)).rejects.toBe(original);

    expect(rename).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    await expect(readdir(dirname(path))).resolves.toEqual(["lease.json"]);
  });
});

describe("reading a lease record during Windows sharing contention", () => {
  it.each(["lstat", "open", "read"] as const)("keeps an unsettled entry when %s repeatedly fails", async (operation) => {
    const { path, root, storage, record, entry } = await liveLease();
    const reject = vi.fn(async () => { throw fsError("EPERM"); });
    if (operation === "lstat") {
      vi.mocked(lstat).mockImplementation((target, options) => target === path ? reject() : fs.lstat(target, options));
    } else if (operation === "open") {
      vi.mocked(open).mockImplementation(reject);
    } else {
      vi.mocked(open).mockImplementation(async (...args) => {
        const handle = await fs.open(...args);
        vi.spyOn(handle, "read").mockImplementation(reject);
        return handle;
      });
    }

    const result = await readMotionJobLeaseRecordSettling(path, record.callerId);
    const attempts = reject.mock.calls.length;

    const live = await storage.readLive((target) => readMotionJobLeaseRecordSettling(target, record.callerId), () => false);
    expect(live).toEqual([]);
    await expect(readdir(root)).resolves.toEqual([entry]);
    expect(result).toBe(LEASE_RECORD_UNSETTLED);
    expect(attempts).toBe(3);
    expect(reject).toHaveBeenCalledTimes(6);
  });

  it.each(["EPERM", "EACCES", "EBUSY"])("reads the record after one Windows open failure with %s", async (code) => {
    const { path, record } = await liveLease();
    vi.mocked(open).mockRejectedValueOnce(fsError(code));

    await expect(readMotionJobLeaseRecordSettling(path, record.callerId)).resolves.toMatchObject({
      jobId: record.jobId, runNonce: record.runNonce, admitted: true
    });
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("returns null immediately for a Linux EPERM", async () => {
    host.platform = "linux";
    const { path, record } = await liveLease();
    vi.mocked(open).mockRejectedValueOnce(fsError("EPERM"));

    await expect(readMotionJobLeaseRecordSettling(path, record.callerId)).resolves.toBeNull();
    expect(open).toHaveBeenCalledTimes(1);
  });
});

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-lease-sharing-"));
  roots.push(root);
  return root;
}

async function leaseFile(): Promise<string> {
  const path = join(await scratch(), "lease.json");
  await writeFile(path, "{}");
  return path;
}

async function liveLease() {
  const root = join(await scratch(), "leases");
  const storage = new MotionJobLeaseRunStorage(root, process.pid);
  const run = { jobId: "job-sharing", runNonce: "12345678-abcd" };
  const record = {
    ...run,
    schema: "shellx-motion/job-lease@1",
    callerId: "caller-a",
    pid: process.pid,
    operation: "render.final",
    lane: "ffmpeg",
    startedAtMs: 1_000,
    admittedAtMs: 1_000,
    heartbeatAtMs: 1_001,
    admitted: true
  };
  await storage.publish(run, record);
  vi.mocked(rename).mockClear();
  const path = storage.recordPath(run);
  return { root, storage, path, record, entry: basename(dirname(path)) };
}

function fsError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

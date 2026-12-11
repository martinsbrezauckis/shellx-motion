/**
 * The lease record reader on a host whose fs constants define neither O_NOFOLLOW nor O_NONBLOCK.
 *
 * Windows is such a host: there the open flags reduce to O_RDONLY, so the open itself follows a
 * final symbolic link, and a planted link to a valid record would pass the descriptor's
 * regular-file and size checks. This file removes both constants for the reader so the fallback
 * can be exercised on Linux and macOS, where creating a symbolic link needs no privilege.
 */
import { constants } from "node:fs";
import { mkdtemp, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({ afterLstat: undefined as undefined | ((path: string) => Promise<void>), fired: false }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, constants: { ...actual.constants, O_NOFOLLOW: undefined, O_NONBLOCK: undefined } };
});

// One-shot hook after the reader's name admission, to swap the name before it is opened.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const facts = await actual.lstat(...args);
      const hook = seam.afterLstat;
      seam.afterLstat = undefined;
      if (hook) {
        seam.fired = true;
        await hook(String(args[0]));
      }
      return facts;
    }
  };
});

import { readMotionJobLeaseRecord } from "./job-lease-run-storage";

const roots: string[] = [];

afterEach(async () => {
  seam.afterLstat = undefined;
  seam.fired = false;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe.skipIf(process.platform === "win32")("lease record reader without O_NOFOLLOW", () => {
  it("runs with neither flag defined", () => {
    expect(constants.O_NOFOLLOW ?? 0).toBe(0);
    expect(constants.O_NONBLOCK ?? 0).toBe(0);
  });

  it("refuses a final symbolic link to an otherwise valid record", async () => {
    const root = await scratch();
    const target = join(root, "target.json");
    await writeFile(target, JSON.stringify(validLease("job-target")));
    const planted = join(root, "planted.json");
    await symlink(target, planted);

    expect(await readMotionJobLeaseRecord(target, "unattributed")).toMatchObject({ jobId: "job-target" });
    expect(await readMotionJobLeaseRecord(planted, "unattributed")).toBeNull();
  });

  it("refuses a name swapped to a link between its admission and the open", async () => {
    const root = await scratch();
    const admitted = join(root, "lease.json");
    const elsewhere = join(root, "elsewhere.json");
    await writeFile(admitted, JSON.stringify(validLease("job-admitted")));
    await writeFile(elsewhere, JSON.stringify(validLease("job-elsewhere")));
    seam.afterLstat = async (path) => {
      if (path !== admitted) return;
      await unlink(admitted);
      await symlink(elsewhere, admitted);
    };

    // The open follows the new link to a valid record; only the descriptor identity check can see
    // that it is not the file whose name was admitted.
    expect(await readMotionJobLeaseRecord(admitted, "unattributed")).toBeNull();
    expect(seam.fired).toBe(true);
  });

  // Every honest update is a temp file renamed over the record. Refusing a read that a heartbeat
  // raced would make enumeration delete a live holder's lease, so the reader looks again.
  it("reads the replacement when an atomic rename lands between admission and open", async () => {
    const root = await scratch();
    const admitted = join(root, "lease.json");
    await writeFile(admitted, JSON.stringify(validLease("job-admitted")));
    seam.afterLstat = async (path) => {
      if (path !== admitted) return;
      const temporary = `${admitted}.tmp`;
      await writeFile(temporary, JSON.stringify({ ...validLease("job-admitted"), heartbeatAtMs: 6_000 }));
      await rename(temporary, admitted);
    };

    expect(await readMotionJobLeaseRecord(admitted, "unattributed")).toMatchObject({ jobId: "job-admitted", heartbeatAtMs: 6_000 });
    expect(seam.fired).toBe(true);
  });
});

function validLease(jobId: string) {
  return {
    schema: "shellx-motion/job-lease@1",
    jobId,
    runNonce: "12345678-abcd",
    pid: 123,
    lane: "ffmpeg",
    operation: "render.final",
    startedAtMs: 1_000,
    admittedAtMs: 1_000,
    heartbeatAtMs: 1_001,
    admitted: true
  };
}

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-job-lease-fallback-"));
  roots.push(root);
  return root;
}

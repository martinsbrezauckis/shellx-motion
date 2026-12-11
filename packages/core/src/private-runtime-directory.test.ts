/**
 * First use of a per-user runtime root when several processes create it at the same instant.
 *
 * Every runtime store (job leases, terminal records, events, plans, admissions) admits its root
 * through `PrivateMotionRuntimeDirectory`, which creates a missing root itself. Each process sees the
 * root missing and calls mkdir; one wins, and the others get EEXIST for a directory that is exactly
 * as private as one they would have adopted a moment later. The loser used to cache that refusal, so
 * its lease directory reported `machineWide: false` for the life of the process.
 *
 * The seam below makes this process lose deterministically: when it is about to create the armed
 * path, a "peer" creates that path first, and the real mkdir then fails with EEXIST.
 */
import { chmod, lstat, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const race = vi.hoisted(() => ({ path: "", peer: undefined as undefined | ((path: string) => Promise<void>), lost: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      const peer = race.peer;
      if (peer && String(args[0]) === race.path) {
        race.peer = undefined;
        await peer(race.path);
        race.lost += 1;
      }
      return await actual.mkdir(...args);
    }
  };
});

import { MotionJobLeaseDirectory } from "./job-lease";
import { PrivateMotionRuntimeDirectory } from "./private-runtime-directory";

const roots: string[] = [];

afterEach(async () => {
  race.path = "";
  race.peer = undefined;
  race.lost = 0;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/** Lose the creation race for `path` to a peer that runs `peer` first. */
function loseCreationRace(path: string, peer: (path: string) => Promise<void> = async (target) => { await mkdir(target, { mode: 0o700 }); }): void {
  race.path = path;
  race.peer = peer;
}

describe("private runtime root created concurrently by another process", () => {
  it("adopts the private root a peer created first", async () => {
    const root = await freshRoot();
    loseCreationRace(root);

    await expect(new PrivateMotionRuntimeDirectory(root).assertCurrent()).resolves.toBeUndefined();
    expect(race.lost).toBe(1);
    expect((await lstat(root)).isDirectory()).toBe(true);
  });

  it("keeps machine-wide lease admission after losing the race for a fresh lease root", async () => {
    const root = await freshRoot();
    const leases = new MotionJobLeaseDirectory({ leaseRoot: root, pid: 4343, isProcessAlive: () => true });
    loseCreationRace(root);

    const claim = await leases.claim({ jobId: "job-first-use", lane: "ffmpeg", operation: "render.final", limit: 1 });

    expect(race.lost).toBe(1);
    expect(claim).toMatchObject({ admitted: true, machineWide: true, rank: 0 });
    expect(leases.isDegraded).toBe(false);
    expect((await leases.readLiveLeases()).map((entry) => entry.jobId)).toEqual(["job-first-use"]);
  });

  // A winner can still be inside its own creation sequence when the loser looks; on Windows the warm
  // DACL helper answers in about 2 ms, and one immediate retry let one process in six degrade.
  it.skipIf(process.platform === "win32")("adopts a peer's root once the peer has finished making it private", async () => {
    const root = await freshRoot();
    loseCreationRace(root, async (target) => {
      await mkdir(target, { mode: 0o700 });
      await chmod(target, 0o750);
      setTimeout(() => { void chmod(target, 0o700); }, 40);
    });

    await expect(new PrivateMotionRuntimeDirectory(root).assertCurrent()).resolves.toBeUndefined();
    expect(race.lost).toBe(1);
  });

  // Every later admission is the same admission: what the peer left must pass every private-directory
  // check on its own, exactly as if this process had started after it.
  it.skipIf(process.platform === "win32")("still refuses a group-readable root a peer created", async () => {
    const root = await freshRoot();
    loseCreationRace(root, async (target) => { await mkdir(target, { mode: 0o700 }); await chmod(target, 0o750); });

    await expect(new PrivateMotionRuntimeDirectory(root).assertCurrent()).rejects.toThrow(/private/i);
    expect(race.lost).toBe(1);
  });

  it.skipIf(process.platform === "win32")("still refuses a symbolic link a peer put at the root", async () => {
    const root = await freshRoot();
    const elsewhere = join(root, "..", "elsewhere");
    await mkdir(elsewhere, { mode: 0o700 });
    loseCreationRace(root, async (target) => { await symlink(elsewhere, target); });

    const leases = new MotionJobLeaseDirectory({ leaseRoot: root, pid: 4344, isProcessAlive: () => true });
    expect(await leases.claim({ jobId: "job-link", lane: "ffmpeg", operation: "render.final", limit: 1 }))
      .toMatchObject({ admitted: true, machineWide: false });
    expect(race.lost).toBe(1);
  });
});

async function freshRoot(): Promise<string> {
  const parent = await mkdtemp(join(tmpdir(), "shellx-motion-runtime-race-"));
  roots.push(parent);
  return join(parent, "runtime");
}

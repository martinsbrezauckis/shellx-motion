import { execFile } from "node:child_process";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, rmdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionJobIdentityClaimStore } from "./job-identity-claim-store";
import { CLAIM_FILE, claimIdentity, serializePointer, serializeState, type StoredState } from "./job-identity-claim-store-model";
import { readClaimPointer, readClaimState, removeClaimDirectory } from "./job-identity-claim-store-storage";
import { queryWindowsOutputAclJson } from "./windows-output-acl-query";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, constants: { ...actual.constants, O_NOFOLLOW: undefined, O_NONBLOCK: undefined } };
});

vi.mock("./windows-output-acl-query", { spy: true });

const roots: string[] = [];
const identity = claimIdentity("test:claim-owner", "test:claim-job");
const admission = { mode: "legacy-planless" } as const;
const pointer = { ...identity, runNonce: "12345678-abcd", pid: 123, admission, claimedAtMs: 1_000 };
const state: StoredState = { ...pointer, phase: "claimed", heartbeatAtMs: 1_000 };

afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(queryWindowsOutputAclJson).mockReset();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function scratch(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-claim-storage-"));
  roots.push(root);
  return root;
}

function simulateWindowsAcl(refusal?: "read" | "owner" | "unavailable") {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.mocked(queryWindowsOutputAclJson).mockImplementation(async (paths) => {
    if (refusal === "unavailable") throw new Error("ACL query unavailable");
    return JSON.stringify(paths.map(() => ({
      currentSid: "S-1-5-21-1-2-3-1000",
      ownerSid: refusal === "owner" ? "S-1-5-21-1-2-3-1001" : "S-1-5-21-1-2-3-1000",
      daclPresent: true,
      daclProtected: false,
      aces: refusal === "read" ? [{ type: "AccessAllowed", sid: "S-1-5-11", accessMask: 1, aceFlags: 0 }] : []
    })));
  });
}

async function looseEntries() {
  const root = await scratch();
  const directory = join(root, "nonce.claim");
  const pointerPath = join(root, "pointer.json");
  const statePath = join(directory, CLAIM_FILE);
  await mkdir(directory, { mode: 0o777 });
  await writeFile(statePath, serializeState(state), { mode: 0o666 });
  await writeFile(pointerPath, serializePointer(pointer), { mode: 0o666 });
  await Promise.all([chmod(directory, 0o755), chmod(statePath, 0o644), chmod(pointerPath, 0o644)]);
  return { directory, pointerPath, statePath };
}

describe.skipIf(process.platform === "win32")("simulated Windows claim storage", () => {
  it("uses native privacy proof for nonce directories and leaves despite Windows mode bits", async () => {
    const { directory, pointerPath, statePath } = await looseEntries();
    expect((await lstat(directory)).mode & 0o077).not.toBe(0);
    expect((await lstat(statePath)).mode & 0o077).not.toBe(0);
    simulateWindowsAcl();

    await expect(readClaimState(directory)).resolves.toEqual(state);
    await expect(readClaimPointer(pointerPath)).resolves.toMatchObject({ kind: "pointer", pointer });
    await expect(removeClaimDirectory(directory)).resolves.toBeUndefined();
    await expect(lstat(directory)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.each(["read", "owner", "unavailable"] as const)("fails closed with %s ACL proof", async (refusal) => {
    const { directory, pointerPath } = await looseEntries();
    simulateWindowsAcl(refusal);

    await expect(readClaimState(directory)).resolves.toBeNull();
    await expect(readClaimPointer(pointerPath)).resolves.toEqual({ kind: "invalid" });
    await expect(removeClaimDirectory(directory)).rejects.toThrow(/private non-symlink directory/);
    await expect(lstat(directory)).resolves.toBeDefined();
    expect(queryWindowsOutputAclJson).toHaveBeenCalled();
  });

  it("keeps POSIX mode admission for the same entries", async () => {
    const { directory, pointerPath } = await looseEntries();

    await expect(readClaimState(directory)).resolves.toBeNull();
    await expect(readClaimPointer(pointerPath)).resolves.toEqual({ kind: "invalid" });
    await expect(removeClaimDirectory(directory)).rejects.toThrow(/private non-symlink directory/);
    expect(queryWindowsOutputAclJson).not.toHaveBeenCalled();
  });
});

describe.skipIf(process.platform !== "win32")("native Windows claim storage", () => {
  async function acquiredClaim() {
    const claimRoot = join(await scratch(), "claims");
    const input = { ...identity, admission };
    const store = (pid: number) => new MotionJobIdentityClaimStore({ claimRoot, pid, isProcessAlive: () => true });
    const first = await store(123).acquire(input);
    if (!first.ok) throw new Error(`Claim refused (${first.code}).`);
    const entry = (await readdir(claimRoot)).find((name) => name.endsWith(".claim"));
    if (!entry) throw new Error("Claim nonce directory is missing.");
    const directory = join(claimRoot, entry);
    return { claimRoot, directory, first: first.handle, input, contender: store(124) };
  }

  it("acquires, advances, heartbeats, excludes a competitor, and releases", async () => {
    const { claimRoot, first, input, contender } = await acquiredClaim();

    await expect(contender.acquire(input)).resolves.toMatchObject({ ok: false, code: "claim_held" });
    await expect(first.advance("settling")).resolves.toMatchObject({ ok: true, claim: { phase: "settling" } });
    await expect(first.heartbeat()).resolves.toMatchObject({ ok: true, claim: { phase: "settling" } });
    await expect(first.release()).resolves.toEqual({ ok: true, released: true });
    await expect(readdir(claimRoot)).resolves.toEqual([]);
    await expect(contender.acquire(input)).resolves.toMatchObject({ ok: true });
  });

  it("refuses a directory junction and a multiply linked state leaf", async () => {
    const { directory, first } = await acquiredClaim();
    const outside = await scratch();
    const statePath = join(directory, CLAIM_FILE);
    const secondLink = join(outside, CLAIM_FILE);
    await link(statePath, secondLink);
    await expect(first.assertHeld()).resolves.toEqual({ ok: false, code: "claim_invalid" });

    await unlink(statePath);
    await rmdir(directory);
    await symlink(outside, directory, "junction");
    await expect(first.assertHeld()).resolves.toEqual({ ok: false, code: "claim_invalid" });
    await expect(lstat(secondLink)).resolves.toMatchObject({ nlink: 1 });
  });

  it.each(["directory", "state", "pointer"] as const)("refuses foreign read access on the %s under a still-private root", async (entry) => {
    const { claimRoot, directory, first } = await acquiredClaim();
    const path = {
      directory,
      state: join(directory, CLAIM_FILE),
      pointer: join(claimRoot, `${identity.ownerKey}.claim-pointer.json`)
    }[entry];
    await promisify(execFile)("icacls.exe", [path, "/grant", "*S-1-5-11:(R)"], { windowsHide: true });

    await expect(first.assertHeld()).resolves.toEqual({ ok: false, code: "claim_invalid" });
    await expect(first.release()).resolves.toEqual({ ok: false, code: "claim_invalid" });
    await expect(lstat(path)).resolves.toBeDefined();
  });
});

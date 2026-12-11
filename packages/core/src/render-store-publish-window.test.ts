import { link, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotionRenderAdmissionStore, motionRenderAdmissionFileName } from "./render-admission-store";
import { createMotionRenderPlan } from "./render-plan";
import { MotionRenderPlanStore, motionRenderPlanBindingFileName } from "./render-plan-store";
import { withTestWorkspace } from "./test-workspace.test-support";

const seam = vi.hoisted(() => ({
  beforeTemporaryWrite: undefined as undefined | (() => Promise<void>),
  beforeTemporaryRemoval: undefined as undefined | (() => Promise<void>),
  onMultiLinkedBinding: undefined as undefined | (() => void)
}));

// Use the real filesystem. Hold publication open until lstat has sampled both names.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const isTemporary = (path: unknown): boolean => typeof path === "string" && path.endsWith(".tmp");
  return {
    ...actual,
    writeFile: async (...args: Parameters<typeof actual.writeFile>) => {
      if (isTemporary(args[0])) await seam.beforeTemporaryWrite?.();
      return await actual.writeFile(...args);
    },
    rm: async (...args: Parameters<typeof actual.rm>) => {
      if (isTemporary(args[0])) await seam.beforeTemporaryRemoval?.();
      return await actual.rm(...args);
    },
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      const facts = await actual.lstat(...args);
      if (facts.isFile() && facts.nlink > 1 && !isTemporary(args[0])) seam.onMultiLinkedBinding?.();
      return facts;
    }
  };
});

const identity = { callerId: "cut:workspace-a", jobId: "cut:render-1" };
const manifestSha256 = "a".repeat(64);
const documentSha256 = "b".repeat(64);
const plan = createMotionRenderPlan({
  package: { id: "pkg_demo", manifestSha256 },
  motion: { id: "motion_demo", documentSha256 },
  lineage: { schema: "shellx-motion/package-render-lineage@1", manifestSha256, motionSha256: documentSha256 },
  output: { preset: "mp4-h264", mediaRole: "final-video", intentSha256: "c".repeat(64) },
  quality: { mode: "none" },
  requested: { lane: "ffmpeg", frameLane: "gpu", delivery: "streamed", segmented: null, fallback: "none" },
  runtime: { engine: "ffmpeg@7.1", routeFingerprint: "d".repeat(64), presetFingerprint: "e".repeat(64), capabilityFingerprint: "f".repeat(64) },
  compatibility: { version: 1, state: "current" }
});
const admission = { mode: "planned", planFingerprint: plan.fingerprint };

const stores = [
  {
    name: "render admission",
    invalid: "admission_invalid",
    retained: { admission },
    filename: motionRenderAdmissionFileName(identity.callerId, identity.jobId),
    create(root: string) {
      const store = new MotionRenderAdmissionStore({ admissionRoot: root });
      return { read: () => store.read(identity), bind: () => store.bind({ ...identity, admission }) };
    }
  },
  {
    name: "render plan",
    invalid: "plan_invalid",
    retained: { plan },
    filename: motionRenderPlanBindingFileName(identity.callerId, identity.jobId),
    create(root: string) {
      const store = new MotionRenderPlanStore({ planRoot: root });
      return { read: () => store.read(identity), bind: () => store.bind({ ...identity, plan }) };
    }
  }
];

const roots: string[] = [];
const releases: Array<() => void> = [];
const pending: Promise<unknown>[] = [];

afterEach(async () => {
  seam.beforeTemporaryWrite = undefined;
  seam.beforeTemporaryRemoval = undefined;
  seam.onMultiLinkedBinding = undefined;
  for (const release of releases.splice(0)) release();
  await Promise.allSettled(pending.splice(0));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function gate(): { wait: Promise<void>; release: () => void } {
  let release!: () => void;
  const wait = new Promise<void>((done) => { release = done; });
  releases.push(release);
  return { wait, release };
}

async function createWorkspace(): Promise<{ anchor: string; root: string }> {
  const workspace = await mkdtemp(join(tmpdir(), "render-publish-window-"));
  roots.push(workspace);
  const anchor = await realpath(workspace);
  return { anchor, root: join(anchor, "journal") };
}

describe.each(stores)("$name publish window", ({ create, filename, invalid, retained }) => {
  it.each(["read", "bind"] as const)("accepts %s once the publisher removes its temporary name", async (operation) => {
    const { anchor, root } = await createWorkspace();
    const store = create(root);
    const linked = gate();
    const closeWindow = gate();
    const observed = gate();
    seam.beforeTemporaryRemoval = async () => {
      linked.release();
      await closeWindow.wait;
    };
    seam.onMultiLinkedBinding = observed.release;

    await withTestWorkspace(anchor, async () => {
      const writer = store.bind();
      pending.push(writer);
      await linked.wait;
      const concurrent = store[operation]();
      pending.push(concurrent);
      await observed.wait;
      closeWindow.release();

      const expected = operation === "bind" ? { ...retained, replayed: true } : retained;
      await expect(writer).resolves.toEqual({ ok: true, ...retained, replayed: false });
      await expect(concurrent).resolves.toEqual({ ok: true, ...expected });
      await expect(readdir(root)).resolves.toEqual([filename]);
    });
  });

  it("replays a writer that loses the no-clobber link during publication", async () => {
    const { anchor, root } = await createWorkspace();
    const store = create(root);
    const loserAtWrite = gate();
    const releaseLoser = gate();
    const linked = gate();
    const closeWindow = gate();
    const observed = gate();
    seam.beforeTemporaryWrite = async () => {
      seam.beforeTemporaryWrite = undefined;
      loserAtWrite.release();
      await releaseLoser.wait;
    };
    seam.beforeTemporaryRemoval = async () => {
      seam.beforeTemporaryRemoval = undefined;
      linked.release();
      await closeWindow.wait;
    };
    seam.onMultiLinkedBinding = observed.release;

    await withTestWorkspace(anchor, async () => {
      // The loser has already observed an absent binding before the winner starts.
      const loser = store.bind();
      pending.push(loser);
      await loserAtWrite.wait;
      const winner = store.bind();
      pending.push(winner);
      await linked.wait;
      releaseLoser.release();
      await observed.wait;
      closeWindow.release();

      await expect(winner).resolves.toEqual({ ok: true, ...retained, replayed: false });
      await expect(loser).resolves.toEqual({ ok: true, ...retained, replayed: true });
      await expect(readdir(root)).resolves.toEqual([filename]);
    });
  });

  it("refuses a binding with a persistent second name and accepts it after unlink", async () => {
    const { anchor, root } = await createWorkspace();
    const store = create(root);
    const secondName = join(root, "second-name");

    await withTestWorkspace(anchor, async () => {
      await expect(store.bind()).resolves.toEqual({ ok: true, ...retained, replayed: false });
      await link(join(root, filename), secondName);
      await expect(Promise.all([store.read(), store.bind()])).resolves.toEqual([
        { ok: false, code: invalid },
        { ok: false, code: invalid }
      ]);
      await rm(secondName);
      await expect(store.read()).resolves.toEqual({ ok: true, ...retained });
      await expect(store.bind()).resolves.toEqual({ ok: true, ...retained, replayed: true });
    });
  });
});

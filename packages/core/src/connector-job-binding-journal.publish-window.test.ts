/**
 * The window in which a freshly published connector binding has two links.
 *
 * `writeNoClobber` publishes with `link(temporary, path)` and removes the temporary name afterwards, so
 * for a moment the binding is multi-linked and the strict single-link reader refuses it.  A concurrent
 * identical writer or a reader that lands in that window must wait for it to close instead of reporting
 * `binding_invalid`, while a binding that stays multi-linked must still fail closed.
 *
 * Natural interleaving is far too narrow to test, so this file holds the writer inside the window with
 * a hook on `node:fs/promises`: it can pause a temporary-file write or removal and observe the moment
 * a reader meets a multi-linked binding.  Nothing in the production module is exported for this.
 */
import { link, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const seam = vi.hoisted(() => ({
  beforeTemporaryWrite: undefined as undefined | (() => Promise<void>),
  beforeTemporaryRemoval: undefined as undefined | (() => Promise<void>),
  onMultiLinkedBinding: undefined as undefined | (() => void)
}));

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

import { MotionConnectorJobBindingJournal, motionConnectorJobOwnerBindingFileName, type MotionConnectorJobBindingInput } from "./connector-job-binding-journal";

const roots: string[] = [];
const releases: Array<() => void> = [];

afterEach(async () => {
  seam.beforeTemporaryWrite = undefined;
  seam.beforeTemporaryRemoval = undefined;
  seam.onMultiLinkedBinding = undefined;
  // A failing assertion must not leave a held writer behind.
  for (const release of releases.splice(0)) release();
  await Promise.all(roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true })));
});

function binding(): MotionConnectorJobBindingInput {
  return {
    jobId: "cut:connector-render-1",
    callerId: "cut:workspace-a",
    capabilityId: "connector.future-render@1",
    descriptorRevision: 3,
    descriptorFingerprint: "a".repeat(64),
    requestSchemaId: "shellx-motion/connector-request/future-render@1",
    catalogFingerprint: "b".repeat(64),
    request: { input: "opaque-source-1", output: "opaque-output-1", quality: "cinematic", durationms: 5000, includeaudio: false }
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  releases.push(resolve);
  return { promise, resolve };
}

async function createJournal(): Promise<{ root: string; journal: MotionConnectorJobBindingJournal }> {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-connector-binding-window-"));
  roots.push(root);
  return { root, journal: new MotionConnectorJobBindingJournal({ bindingRoot: root }) };
}

describe("MotionConnectorJobBindingJournal publish window", () => {
  it("accepts an identical writer that finds the binding between the link and the temporary removal", async () => {
    const { root, journal } = await createJournal();
    const linked = deferred();
    const closeWindow = deferred();
    const readerMetWindow = deferred();
    seam.beforeTemporaryRemoval = async () => {
      linked.resolve();
      await closeWindow.promise;
    };
    seam.onMultiLinkedBinding = () => readerMetWindow.resolve();

    const first = journal.write(binding());
    await linked.promise;
    // The binding is published and the first writer is held before it removes its temporary name.
    const second = journal.write(binding());
    await readerMetWindow.promise;
    closeWindow.resolve();

    await expect(first).resolves.toMatchObject({ ok: true, replayed: false });
    await expect(second).resolves.toMatchObject({ ok: true, replayed: true });
    await expect(readdir(root)).resolves.toEqual([motionConnectorJobOwnerBindingFileName("cut:workspace-a", "cut:connector-render-1")]);
  });

  it("accepts an identical writer whose link loses to a binding that is still multi-linked", async () => {
    const { journal } = await createJournal();
    const loserAtTemporary = deferred();
    const releaseLoser = deferred();
    const linked = deferred();
    const closeWindow = deferred();
    const loserMetWindow = deferred();
    let temporaryWrites = 0;
    let temporaryRemovals = 0;
    seam.beforeTemporaryWrite = async () => {
      temporaryWrites += 1;
      if (temporaryWrites !== 1) return;
      loserAtTemporary.resolve();
      await releaseLoser.promise;
    };
    seam.beforeTemporaryRemoval = async () => {
      temporaryRemovals += 1;
      if (temporaryRemovals !== 1) return;
      linked.resolve();
      await closeWindow.promise;
    };
    seam.onMultiLinkedBinding = () => loserMetWindow.resolve();

    // The loser has already seen no binding when it is held before writing its temporary file.
    const loser = journal.write(binding());
    await loserAtTemporary.promise;
    const winner = journal.write(binding());
    await linked.promise;
    releaseLoser.resolve();
    // The loser's link now fails with EEXIST and it reads a binding whose winner has not unlinked yet.
    await loserMetWindow.promise;
    closeWindow.resolve();

    await expect(winner).resolves.toMatchObject({ ok: true, replayed: false });
    await expect(loser).resolves.toMatchObject({ ok: true, replayed: true });
  });

  it("lets a reader ride out the window instead of reporting an invalid binding", async () => {
    const { journal } = await createJournal();
    const linked = deferred();
    const closeWindow = deferred();
    const readerMetWindow = deferred();
    seam.beforeTemporaryRemoval = async () => {
      linked.resolve();
      await closeWindow.promise;
    };
    seam.onMultiLinkedBinding = () => readerMetWindow.resolve();

    const writer = journal.write(binding());
    await linked.promise;
    const reader = journal.read({ jobId: "cut:connector-render-1", callerId: "cut:workspace-a" });
    await readerMetWindow.promise;
    closeWindow.resolve();

    await expect(writer).resolves.toMatchObject({ ok: true, replayed: false });
    await expect(reader).resolves.toMatchObject({ ok: true, binding: { jobId: "cut:connector-render-1" } });
  });

  it("still fails closed for a binding that stays multi-linked, and recovers once the extra name is gone", async () => {
    const { root, journal } = await createJournal();
    const path = join(root, motionConnectorJobOwnerBindingFileName("cut:workspace-a", "cut:connector-render-1"));
    await expect(journal.write(binding())).resolves.toMatchObject({ ok: true, replayed: false });
    const planted = join(root, "planted-second-name");
    await link(path, planted);

    await expect(journal.read({ jobId: "cut:connector-render-1", callerId: "cut:workspace-a" })).resolves.toEqual({ ok: false, code: "binding_invalid" });
    await expect(journal.write(binding())).resolves.toEqual({ ok: false, code: "binding_invalid" });

    await rm(planted);
    await expect(journal.read({ jobId: "cut:connector-render-1", callerId: "cut:workspace-a" })).resolves.toMatchObject({ ok: true });
    await expect(journal.write(binding())).resolves.toMatchObject({ ok: true, replayed: true });
  });
});

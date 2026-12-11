import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ExistingDirectoryAuthority } from "./output-path-topology";
import { withTestWorkspace } from "./test-workspace.test-support";
import {
  MAX_REVIEW_BUNDLE_RECEIPT_TREE_DIRECTORIES,
  MAX_REVIEW_BUNDLE_RECEIPT_TREE_ENTRIES,
  MAX_REVIEW_BUNDLE_RECEIPT_BYTES,
  readReviewBundleReceiptEntries,
  REVIEW_BUNDLE_RECEIPT_TRAVERSAL_LIMITS
} from "./review-bundle-receipt-data";

const race = vi.hoisted(() => ({
  beforeOpen: undefined as { path: string; replace: () => Promise<void> } | undefined,
  afterScan: undefined as { path: string; replace: () => Promise<void> } | undefined,
  entries: undefined as { root: string; names: string[] } | undefined
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  // Linux opens children relative to a retained descriptor. Match the exact parent and leaf
  // without resolving the leaf itself, since it is the entry being replaced.
  async function beforeOpen(path: string): Promise<void> {
    const target = race.beforeOpen;
    if (!target || basename(path) !== basename(target.path)) return;
    if (path !== target.path && (!path.startsWith("/proc/self/fd/")
      || await actual.realpath(dirname(path)) !== dirname(target.path))) return;
    race.beforeOpen = undefined;
    await target.replace();
  }
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      await beforeOpen(String(args[0]));
      return await actual.open(...args);
    },
    opendir: async (...args: Parameters<typeof actual.opendir>) => {
      const path = String(args[0]);
      await beforeOpen(path);
      const dir = await actual.opendir(...args);
      const entries = race.entries;
      if (entries && (path === entries.root || (path.startsWith("/proc/self/fd/")
        && await actual.realpath(path) === entries.root))) {
        const iterate = dir[Symbol.asyncIterator].bind(dir);
        dir[Symbol.asyncIterator] = async function* () {
          for await (const entry of iterate()) {
            yield entry;
            for (const name of entries.names) yield Object.assign(Object.create(entry) as typeof entry, { name });
          }
          return undefined;
        };
      }
      const target = race.afterScan;
      if (target && (path === target.path || (path.startsWith("/proc/self/fd/")
        && await actual.realpath(path) === target.path))) {
        const iterate = dir[Symbol.asyncIterator].bind(dir);
        // Replace the name after the real cursor is exhausted, before traversal rechecks identity.
        dir[Symbol.asyncIterator] = async function* () {
          yield* iterate();
          race.afterScan = undefined;
          await target.replace();
          return undefined;
        };
      }
      return dir;
    }
  };
});

const roots: string[] = [];

afterEach(async () => {
  race.beforeOpen = undefined;
  race.afterScan = undefined;
  race.entries = undefined;
  await Promise.all(roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true })));
});

describe("direct review-bundle receipt admission", () => {
  it("admits 256 receipt names before reading a leaf and refuses 257", async () => {
    await withinWorkspace(async (parent) => {
      const authority = await fixtureReceiptScan(parent, "receipt.json", "{");
      const names = Array.from({ length: 255 }, (_, index) => `synthetic-${index}.json`);
      race.entries = { root: authority.path, names };

      // The first real leaf has invalid JSON, so this error proves the scan reached ingestion.
      await expect(readReviewBundleReceiptEntries(authority.path, authority)).rejects.toThrow(SyntaxError);
      names.push("one-too-many.json");
      await expect(readReviewBundleReceiptEntries(authority.path, authority))
        .rejects.toThrow(/Review bundle receipt traversal exceeds the 256-file limit/);
    });
  });

  it("refuses a receipt tree that exceeds the retained path-depth boundary", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-depth-"));
      roots.push(receiptsRoot);
      let nested = receiptsRoot;
      for (let index = 0; index < REVIEW_BUNDLE_RECEIPT_TRAVERSAL_LIMITS.maxPathDepth; index += 1) {
        nested = join(nested, `nested-${index}`);
        await mkdir(nested);
      }

      await expect(readReviewBundleReceiptEntries(receiptsRoot))
        .rejects.toThrow(/Review bundle receipt traversal exceeds the 16-component path-depth limit/);
    });
  });

  it("refuses directory fan-out before it becomes unbounded traversal work", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-directories-"));
      roots.push(receiptsRoot);
      await Promise.all(Array.from({ length: MAX_REVIEW_BUNDLE_RECEIPT_TREE_DIRECTORIES }, async (_, index) => {
        await mkdir(join(receiptsRoot, `directory-${index}`));
      }));

      await expect(readReviewBundleReceiptEntries(receiptsRoot))
        .rejects.toThrow(new RegExp(`Review bundle receipt traversal exceeds the ${MAX_REVIEW_BUNDLE_RECEIPT_TREE_DIRECTORIES}-directory limit`));
    });
  });

  it("admits 4,096 entries and refuses 4,097 even when most are non-receipts", async () => {
    await withinWorkspace(async (parent) => {
      const authority = await fixtureReceiptScan(parent, "receipt.json", receiptBytes("entry-limit"));
      const names = Array.from({ length: MAX_REVIEW_BUNDLE_RECEIPT_TREE_ENTRIES - 1 }, (_, index) => `noise-${index}.txt`);
      race.entries = { root: authority.path, names };

      await expect(readReviewBundleReceiptEntries(authority.path, authority)).resolves.toMatchObject([
        { relativePath: "receipt.json", receipt: { id: "entry-limit" } }
      ]);
      names.push("one-too-many.txt");
      await expect(readReviewBundleReceiptEntries(authority.path, authority))
        .rejects.toThrow(/Review bundle receipt traversal exceeds the 4096-entry limit/);
    });
  });

  it("refuses a selected root that was replaced after its authority was retained", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-root-"));
      const originalRoot = `${receiptsRoot}-original`;
      roots.push(receiptsRoot, originalRoot);
      const authority = await ExistingDirectoryAuthority.acquire(receiptsRoot);

      await rename(receiptsRoot, originalRoot);
      await mkdir(receiptsRoot, { mode: 0o700 });
      await writeFile(join(receiptsRoot, "replacement.receipt.json"), receiptBytes("replacement-root"));

      await expect(readReviewBundleReceiptEntries(receiptsRoot, authority))
        .rejects.toThrow(/changed after (Motion captured its identity|admission|topology)/);
    });
  });

  it.runIf(process.platform === "linux")("refuses a nested directory substituted after Dirent classification", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-directory-race-"));
      const nested = join(receiptsRoot, "nested");
      const displaced = join(receiptsRoot, "nested-admitted");
      const outside = await mkdtemp(join(parent, "shellx-motion-review-receipt-directory-outside-"));
      roots.push(receiptsRoot, outside);
      await mkdir(nested, { mode: 0o700 });
      await writeFile(join(nested, "render.receipt.json"), receiptBytes("nested-admitted"));
      await writeFile(join(outside, "replacement.receipt.json"), receiptBytes("outside-replacement"));
      race.beforeOpen = { path: await realpath(nested), replace: async () => {
        await rename(nested, displaced);
        await symlink(outside, nested, "dir");
      } };

      await expect(readReviewBundleReceiptEntries(receiptsRoot))
        .rejects.toThrow(/directory changed while it was opened|symbolic link/i);
      expect(race.beforeOpen).toBeUndefined();
    });
  });

  it("refuses a regular nested directory replacement after identity admission", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-directory-identity-race-"));
      const nested = join(receiptsRoot, "nested");
      const displaced = join(receiptsRoot, "nested-admitted");
      const replacement = join(receiptsRoot, "nested-replacement");
      roots.push(receiptsRoot);
      await Promise.all([mkdir(nested, { mode: 0o700 }), mkdir(replacement, { mode: 0o700 })]);
      await writeFile(join(nested, "render.receipt.json"), receiptBytes("nested-admitted"));
      await writeFile(join(replacement, "render.receipt.json"), receiptBytes("nested-replacement"));
      race.beforeOpen = { path: await realpath(nested), replace: async () => {
        await rename(nested, displaced);
        await rename(replacement, nested);
      } };

      await expect(readReviewBundleReceiptEntries(receiptsRoot))
        .rejects.toThrow(/directory changed while it was verified/i);
      expect(race.beforeOpen).toBeUndefined();
    });
  });

  it("refuses a retained nested directory replacement before post-recursion recheck", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-directory-post-recursion-race-"));
      const nested = join(receiptsRoot, "nested");
      const displaced = join(receiptsRoot, "nested-admitted");
      const replacement = join(receiptsRoot, "nested-replacement");
      const receiptName = "render.receipt.json";
      roots.push(receiptsRoot);
      await Promise.all([mkdir(nested, { mode: 0o700 }), mkdir(replacement, { mode: 0o700 })]);
      await writeFile(join(nested, receiptName), receiptBytes("nested-admitted"));
      await writeFile(join(replacement, receiptName), receiptBytes("nested-replacement"));
      race.afterScan = { path: await realpath(nested), replace: async () => {
        await rename(nested, displaced);
        await rename(replacement, nested);
      } };

      await expect(readReviewBundleReceiptEntries(receiptsRoot))
        .rejects.toThrow(/directory changed while it was verified/i);
      expect(race.afterScan).toBeUndefined();
    });
  });

  it("keeps the admitted nested receipt root-relative", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-nested-"));
      const nested = join(receiptsRoot, "nested");
      roots.push(receiptsRoot);
      await mkdir(nested, { mode: 0o700 });
      await writeFile(join(nested, "render.receipt.json"), receiptBytes("nested-receipt"));

      await expect(readReviewBundleReceiptEntries(receiptsRoot)).resolves.toMatchObject([
        { relativePath: "nested/render.receipt.json", receipt: { id: "nested-receipt" } }
      ]);
    });
  });

  it("refuses an oversized receipt before allocating or parsing it", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-per-file-"));
      roots.push(receiptsRoot);
      await writeFile(join(receiptsRoot, "oversized.receipt.json"), receiptBytes("oversized", MAX_REVIEW_BUNDLE_RECEIPT_BYTES + 1));

      await expect(readReviewBundleReceiptEntries(receiptsRoot))
        .rejects.toThrow(/Review bundle receipt exceeds its byte limit and must be a bounded regular non-symlink file/);
    });
  });

  it("refuses malformed receipt JSON without treating it as an omission", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-malformed-"));
      roots.push(receiptsRoot);
      await writeFile(join(receiptsRoot, "malformed.receipt.json"), "{", "utf8");

      await expect(readReviewBundleReceiptEntries(receiptsRoot)).rejects.toThrow(SyntaxError);
    });
  });

  it("does not execute an untyped third public-call argument", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-public-signature-"));
      roots.push(receiptsRoot);
      await writeFile(join(receiptsRoot, "render.receipt.json"), receiptBytes("public-signature"));
      let callbackRan = false;

      const result = Reflect.apply(readReviewBundleReceiptEntries, undefined, [receiptsRoot, undefined, {
        afterReceiptPreflight: () => { callbackRan = true; }
      }]) as Promise<unknown>;
      await expect(result).resolves.toBeDefined();
      expect(callbackRan).toBe(false);
    });
  });

  it("refuses a receipt leaf replaced between metadata admission and the stable read", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-leaf-race-"));
      const receiptPath = join(receiptsRoot, "render.receipt.json");
      const displaced = join(receiptsRoot, "render-admitted.receipt.json");
      const replacement = join(receiptsRoot, "replacement.txt");
      roots.push(receiptsRoot);
      await writeFile(receiptPath, receiptBytes("leaf-admitted"));
      await writeFile(replacement, receiptBytes("leaf-replacement"));
      race.beforeOpen = { path: await realpath(receiptPath), replace: async () => {
        await rename(receiptPath, displaced);
        await rename(replacement, receiptPath);
      } };

      await expect(readReviewBundleReceiptEntries(receiptsRoot))
        .rejects.toThrow(/changed before it was read/i);
      expect(race.beforeOpen).toBeUndefined();
    });
  });

  it("reserves the aggregate byte budget before reading another receipt", async () => {
    await withinWorkspace(async (parent) => {
      const receiptsRoot = await mkdtemp(join(parent, "shellx-motion-review-receipt-aggregate-"));
      roots.push(receiptsRoot);
      const receiptBytesPerFile = Math.floor(REVIEW_BUNDLE_RECEIPT_TRAVERSAL_LIMITS.maxAggregateBytes / 5) + 1;
      await Promise.all(Array.from({ length: 5 }, async (_, index) => {
        await writeFile(join(receiptsRoot, `${index}.receipt.json`), receiptBytes(`aggregate-${index}`, receiptBytesPerFile));
      }));

      await expect(readReviewBundleReceiptEntries(receiptsRoot))
        .rejects.toThrow(new RegExp(`Review bundle receipt traversal exceeds the ${REVIEW_BUNDLE_RECEIPT_TRAVERSAL_LIMITS.maxAggregateBytes}-byte aggregate limit`));
    });
  });
});

function receiptBytes(id: string, minimumByteLength?: number): Buffer {
  const receipt = Buffer.from(`${JSON.stringify({
    schema: "shellx-motion/receipt@1",
    id,
    operation: "render.final",
    status: "passed",
    packageId: "pkg_review",
    inputHashes: {},
    createdAt: "2026-08-31T00:00:00.000Z",
    lane: "ffmpeg",
    output: {},
    warnings: []
  })}\n`, "utf8");
  if (minimumByteLength === undefined) return receipt;
  const bytes = Buffer.alloc(minimumByteLength, 0x20);
  receipt.copy(bytes);
  return bytes;
}

async function fixtureReceiptScan(parent: string, name: string, bytes: string | Buffer) {
  const root = await mkdtemp(join(parent, "shellx-motion-review-receipt-scan-"));
  roots.push(root);
  await writeFile(join(root, name), bytes);
  const authority = await ExistingDirectoryAuthority.acquire(await realpath(root));
  // These synthetic entries measure the real counters. The disk-backed cases exercise root rechecks.
  return { path: authority.path, assertCurrent: async () => {} };
}

async function withinWorkspace<T>(action: (parent: string) => Promise<T>): Promise<T> {
  const parent = resolve(".scratch");
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") return await action(parent);
  return await withTestWorkspace(parent, async () => await action(parent));
}

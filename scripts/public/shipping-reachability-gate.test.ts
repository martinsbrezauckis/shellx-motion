import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectShippingReachability, WITHHELD_POINTER_FILE } from "./shipping-reachability-gate.mjs";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function write(root: string, relativePath: string, text: string): Promise<void> {
  await mkdir(dirname(join(root, relativePath)), { recursive: true });
  await writeFile(join(root, relativePath), text, "utf8");
}

/** One package: `index` reaches `used`; `orphan` and `held-probe` are reached by nothing. */
async function fixtureTree(manifest?: unknown): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-reachability-"));
  roots.push(root);
  await write(root, "packages/p/package.json", JSON.stringify({ name: "@fixture/p", exports: { ".": "./src/index.ts" } }));
  await write(root, "packages/p/src/index.ts", 'export { used } from "./used.js";\n');
  await write(root, "packages/p/src/used.ts", "export const used = 1;\n");
  await write(root, "packages/p/src/orphan.ts", "export const orphan = 1;\n");
  await write(root, "packages/p/src/held-probe.ts", "export const probe = 1;\n");
  // Unreachable, but the naming convention already keeps it out of the tarball.
  await write(root, "packages/p/src/unadopted/later.ts", "export const later = 1;\n");
  if (manifest !== undefined) {
    await write(root, "selection/manifest.json", JSON.stringify(manifest));
    await write(root, WITHHELD_POINTER_FILE, JSON.stringify({ withheldBy: "selection/manifest.json" }));
  }
  return root;
}

describe("shipping reachability", () => {
  it("reports every shipping module that no entry point reaches", async () => {
    const root = await fixtureTree();

    const result = inspectShippingReachability(root);

    expect(result.orphans.sort()).toEqual(["packages/p/src/held-probe.ts", "packages/p/src/orphan.ts"]);
    expect(result.withheld).toEqual([]);
    expect(result.inspected).toBe(4);
  });

  it("does not count a module the selection manifest withholds, and still reports the rest", async () => {
    const root = await fixtureTree({
      excludeWithin: [
        { glob: "**/packages/p/src/held-probe.ts", why: "withheld", mustMatch: true },
        // Hygiene globs are not decisions about what ships and must not widen the allowance.
        { glob: "**/packages/p/src/orphan.ts", why: "hygiene" }
      ]
    });

    const result = inspectShippingReachability(root);

    expect(result.withheld).toEqual(["packages/p/src/held-probe.ts"]);
    expect(result.orphans).toEqual(["packages/p/src/orphan.ts"]);
    expect(result.inspected).toBe(3);
  });

  it("applies the manifest's own glob semantics, not a substring match", async () => {
    const root = await fixtureTree({
      excludeWithin: [{ glob: "**/packages/other/src/held-probe.ts", why: "a different package", mustMatch: true }]
    });

    expect(inspectShippingReachability(root).orphans.sort()).toEqual(["packages/p/src/held-probe.ts", "packages/p/src/orphan.ts"]);
  });

  it("is fully strict in a tree without the pointer file", async () => {
    const root = await fixtureTree();
    // A manifest-shaped file that no pointer names grants nothing.
    await write(root, "selection/manifest.json", JSON.stringify({ excludeWithin: [{ glob: "**/*.ts", mustMatch: true }] }));

    expect(inspectShippingReachability(root).orphans).toHaveLength(2);
  });

  it("rejects a pointer that leaves the tree or names a missing manifest", async () => {
    const outside = await fixtureTree();
    await write(outside, WITHHELD_POINTER_FILE, JSON.stringify({ withheldBy: "../elsewhere.json" }));
    expect(() => inspectShippingReachability(outside)).toThrow(/inside the tree/u);

    const missing = await fixtureTree();
    await write(missing, WITHHELD_POINTER_FILE, JSON.stringify({ withheldBy: "selection/none.json" }));
    expect(() => inspectShippingReachability(missing)).toThrow(/does not exist/u);
  });

  it("finds no unreachable shipping module in this checkout", () => {
    const result = inspectShippingReachability();

    expect(result.orphans).toEqual([]);
    expect(result.inspected).toBeGreaterThan(1_000);
  });
});

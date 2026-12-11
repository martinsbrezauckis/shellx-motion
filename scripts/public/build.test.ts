/**
 * `build.mjs` checks launcher mode only where POSIX uses it for direct execution.
 * Windows ships the repository-owned `.mjs` launcher as source, so the file must exist and
 * remain regular, but its non-portable POSIX executable bit is not a build gate.
 */
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { assertExecutableRuntimeAsset } from "./build.mjs";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(async (root) => await rm(root, { recursive: true, force: true })));
});

async function nonExecutableLauncher(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-build-launcher-"));
  roots.push(root);
  const launcher = join(root, "enforced-untrusted-browser-launcher.mjs");
  await writeFile(launcher, "#!/usr/bin/env node\n", "utf8");
  await chmod(launcher, 0o644);
  return launcher;
}

const rendererBrowser = { name: "@shellx-motion/renderer-browser" };

describe("assertExecutableRuntimeAsset", () => {
  it("accepts a regular source launcher without POSIX execute bits on Windows", async () => {
    const launcher = await nonExecutableLauncher();

    expect(() => assertExecutableRuntimeAsset(rendererBrowser, launcher, "win32")).not.toThrow();
  });

  it.each(["linux", "darwin"] as const)("rejects a source launcher without POSIX execute bits on %s", async (platform) => {
    const launcher = await nonExecutableLauncher();

    expect(() => assertExecutableRuntimeAsset(rendererBrowser, launcher, platform)).toThrow(
      "runtime launcher must be a source executable"
    );
  });

  it("still rejects a non-file launcher on Windows", async () => {
    const root = await mkdtemp(join(tmpdir(), "shellx-motion-build-launcher-directory-"));
    roots.push(root);
    const launcherDirectory = join(root, "enforced-untrusted-browser-launcher.mjs");
    await mkdir(launcherDirectory);

    expect(() => assertExecutableRuntimeAsset(rendererBrowser, launcherDirectory, "win32")).toThrow(
      "runtime launcher must be a source executable"
    );
  });
});

async function buildWorkspace() {
  // The miniature workspace reuses the checkout's TypeScript via Node's parent lookup.
  const scratch = fileURLToPath(new URL("../../.scratch", import.meta.url));
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  const root = await mkdtemp(join(scratch, "build-test-"));
  roots.push(root);
  const scripts = join(root, "scripts", "public");
  await mkdir(scripts, { recursive: true });
  for (const script of ["build.mjs", "build-package-output.mjs", "source-modules.mjs", "packed-source-inventory.mjs"]) {
    await copyFile(new URL(script, import.meta.url), join(scripts, script));
  }
  await writeFile(join(scripts, "packed-source-inventory.json"), JSON.stringify({
    packages: {}, packageMetadata: {}, workspaceMetadata: [], docsPublic: []
  }));
  return {
    async addPackage(name: string, manifest: object = {}) {
      const dir = join(root, "packages", name);
      const src = join(dir, "src");
      await mkdir(src, { recursive: true });
      await writeFile(join(dir, "package.json"), JSON.stringify({ name, files: ["dist"], ...manifest }));
      await writeFile(join(dir, "tsconfig.json"), JSON.stringify({
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true, types: [] },
        include: ["src/**/*.ts"]
      }));
      return { src, dist: join(dir, "dist") };
    },
    build(...args: string[]) {
      const result = spawnSync(process.execPath, [join(scripts, "build.mjs"), ...args], { cwd: root, encoding: "utf8" });
      if (result.error) throw result.error;
      return { status: result.status, output: result.stdout + result.stderr };
    }
  };
}

describe("build entry point", () => {
  it("replaces retired JavaScript, declarations and maps on a normal rebuild", async () => {
    const workspace = await buildWorkspace();
    const { src, dist } = await workspace.addPackage("build-fixture", { bin: { fixture: "./dist/index.js" } });
    await writeFile(join(src, "retired.ts"), "export const value = 'original';\n");
    await writeFile(join(src, "index.ts"), "export { value } from './retired';\n");
    const first = workspace.build();
    expect(first.status, first.output).toBe(0);
    const retiredFiles = ["retired.d.ts", "retired.js", "retired.js.map"];
    expect(await readdir(dist)).toEqual(expect.arrayContaining(retiredFiles));

    await rename(join(src, "retired.ts"), join(src, "replacement.ts"));
    await writeFile(join(src, "index.ts"), "export { value } from './replacement';\n");
    const second = workspace.build();
    expect(second.status, second.output).toBe(0);
    expect((await readdir(dist)).sort()).toEqual([
      "index.d.ts", "index.js", "index.js.map", "replacement.d.ts", "replacement.js", "replacement.js.map"
    ]);
    expect(await readFile(join(dist, "index.js"), "utf8")).toMatch(/^#!\/usr\/bin\/env node\n.*from '\.\/replacement\.js'/);
    expect(await readFile(join(dist, "index.d.ts"), "utf8")).toContain("'./replacement.js'");
    expect(JSON.parse(await readFile(join(dist, "index.js.map"), "utf8")).sources).toEqual(["../src/index.ts"]);
  });

  it("keeps the previous output when a rebuild fails verification", async () => {
    const workspace = await buildWorkspace();
    const { src, dist } = await workspace.addPackage("build-fixture", { bin: { fixture: "./dist/entry.js" } });
    const entry = join(src, "entry.ts");
    const builtEntry = join(dist, "entry.js");
    await writeFile(entry, "export const value: string = 'original';\n");
    const first = workspace.build();
    expect(first.status, first.output).toBe(0);
    const files = (await readdir(dist)).sort();
    const previous = await Promise.all(files.map((file) => readFile(join(dist, file))));

    await writeFile(entry, "export const value: string = 42;\n");
    const invalid = workspace.build();
    expect(invalid.output).toContain("TS2322");
    expect(invalid.status).toBe(1);
    expect(await readFile(builtEntry)).toEqual(previous[files.indexOf("entry.js")]);

    await rename(entry, join(src, "replacement.ts"));
    await writeFile(join(src, "replacement.ts"), "export const value = 'renamed';\n");
    const missingBin = workspace.build();
    expect(missingBin.output).toContain("bin target missing after emit");
    expect(missingBin.status).toBe(1);
    expect((await readdir(dist)).sort()).toEqual(files);
    expect(await Promise.all(files.map((file) => readFile(join(dist, file))))).toEqual(previous);
  });

  it("keeps dependency output available for a scoped clean build", async () => {
    const workspace = await buildWorkspace();
    const dependency = await workspace.addPackage("build-fixture-dep", { exports: "./src/index.ts" });
    const consumer = await workspace.addPackage("build-fixture", { dependencies: { "build-fixture-dep": "workspace:*" } });
    await writeFile(join(dependency.src, "index.ts"), "export const value = 'dependency';\n");
    await writeFile(join(consumer.src, "index.ts"), "export { value } from 'build-fixture-dep';\n");
    const first = workspace.build();
    expect(first.status, first.output).toBe(0);

    await writeFile(join(dependency.dist, "untouched"), "dependency output\n");
    await writeFile(join(consumer.dist, "retired"), "obsolete output\n");
    const scoped = workspace.build("--clean", "--package", "build-fixture");
    expect(scoped.status, scoped.output).toBe(0);
    expect(await readFile(join(dependency.dist, "untouched"), "utf8")).toBe("dependency output\n");
    expect(await readdir(consumer.dist)).not.toContain("retired");
  });
});

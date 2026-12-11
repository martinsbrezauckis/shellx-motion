import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const repositoryRoot = resolve(import.meta.dirname, "..", "..");
const gate = join(repositoryRoot, "scripts/public/module-size-gate.mjs");
const fixtureRoot = join(repositoryRoot, "scripts/public/fixtures/module-size-gate");
const temporaryRoots: string[] = [];

type Fixture = {
  expectedExit: number;
  expectedOutput: string;
  lines: number;
  relativePath: string;
};

afterEach(async () => {
  await Promise.all(temporaryRoots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

async function createRoot() {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-module-size-gate-"));
  temporaryRoots.push(root);
  return root;
}

async function runGateWithModule(relativePath: string, lines: number) {
  const root = await createRoot();
  const target = join(root, relativePath);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, "// fixture line\n".repeat(lines));
  return spawnSync(process.execPath, [gate, "--root", root], { encoding: "utf8" });
}

async function runFixture(name: string) {
  const fixture = JSON.parse(await readFile(join(fixtureRoot, `${name}.json`), "utf8")) as Fixture;
  const result = await runGateWithModule(fixture.relativePath, fixture.lines);
  return { fixture, result };
}

describe("module-size-gate", () => {
  it("rejects an unknown production module above its package default", async () => {
    const { fixture, result } = await runFixture("unknown-production-module");
    expect(result.status).toBe(fixture.expectedExit);
    expect(result.stderr).toContain(fixture.expectedOutput);
  });

  it("allows a small unknown production module under its package default", async () => {
    const { fixture, result } = await runFixture("allowed-small-module");
    expect(result.status).toBe(fixture.expectedExit);
    expect(result.stdout).toContain(fixture.expectedOutput);
  });

  it("honors a reviewed legacy baseline only for its named existing path", async () => {
    const { fixture, result } = await runFixture("reviewed-legacy-exception");
    expect(result.status).toBe(fixture.expectedExit);
    expect(result.stdout).toContain(fixture.expectedOutput);
  });

  it("does not grant a retired allowance to a reintroduced path", async () => {
    const path = "packages/connectors/src/canvas-to-cut.test.ts";
    const result = await runGateWithModule(path, 601);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${path}: 601 lines exceeds 600`);
  });

  it("requires a retained raised cap to be removed once the file meets the default", async () => {
    const path = "packages/core/src/capabilities.ts";
    const result = await runGateWithModule(path, 350);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${path}: remove raised cap because 350 lines fit within the default limit of 350`);
  });

  it("rejects absent exception paths during the default checkout check", async () => {
    const root = await createRoot();
    const copiedGate = join(root, "scripts/public/module-size-gate.mjs");
    await mkdir(dirname(copiedGate), { recursive: true });
    await copyFile(gate, copiedGate);
    const result = spawnSync(process.execPath, [copiedGate], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("packages/core/src/timeline.ts: exception path is missing from the gate");
  });

  it("governs new shipped Workbench scripts at the production default", async () => {
    const path = "packages/debug-server/workbench/nested/new-panel.js";
    const result = await runGateWithModule(path, 351);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${path}: 351 lines exceeds 350`);
  });

  it("rejects growth of a named Workbench incumbent", async () => {
    const path = "packages/debug-server/workbench/workbench.js";
    const result = await runGateWithModule(path, 1_521);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${path}: 1521 lines exceeds 1520`);
  });
});

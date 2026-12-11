import { readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "../..");

it("includes root tooling in the workspace no-emit typecheck", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { scripts: Record<string, string> };
  const configRelativePath = /\btsc -p (\S+)/.exec(pkg.scripts.typecheck)?.[1];
  expect(configRelativePath).toBeDefined();
  const configPath = join(root, configRelativePath!);
  const loaded = ts.readConfigFile(configPath, ts.sys.readFile);
  expect(loaded.error).toBeUndefined();
  const project = ts.parseJsonConfigFileContent(loaded.config, ts.sys, dirname(configPath));
  expect(project.errors).toEqual([]);
  expect(project.options).toMatchObject({ strict: true, noEmit: true });
  const files = project.fileNames.map((file) => relative(root, file).split(sep).join("/"));
  expect(files).toEqual(expect.arrayContaining([
    "scripts/public/rendering-sample-catalog.ts",
    "scripts/public/module-size-gate.mjs",
    "vitest.color-alpha.config.ts",
    "vitest.particle-field.config.ts",
    "vitest.scripts.config.ts",
    "vitest.trust-coverage.config.ts"
  ]));
});

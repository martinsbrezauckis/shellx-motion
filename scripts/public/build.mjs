#!/usr/bin/env node
/**
 * scripts/public/build.mjs — the workspace build: TypeScript emit + Node-ESM specifier repair.
 *
 * ROLE
 * ----
 * Turns every publishable workspace package under `packages/` into runnable JavaScript
 * (`dist/*.js`) plus type declarations (`dist/*.d.ts`), so the packages can be packed and
 * installed. Before this existed, `bin` and `exports` pointed at raw `.ts` and nothing about
 * ShellX Motion could be installed by a user.
 *
 * WHY A SCRIPT INSTEAD OF PLAIN `tsc -b`
 * --------------------------------------
 * The source tree is written for a bundler-style resolver: `tsconfig.base.json` sets
 * `moduleResolution: "Bundler"`, and ~540 relative imports are extensionless
 * (`from "../types"`) while ~320 already carry `.js`. `tsc` copies module specifiers through
 * verbatim — there is no compiler flag that adds extensions (checked against TS 5.9). So a
 * plain `tsc` emit produces `.js` that Node's ESM resolver rejects with ERR_MODULE_NOT_FOUND.
 *
 * The two ways out are (a) rewrite every extensionless import in `src/**` to `./x.js`, or
 * (b) repair the specifiers on the emitted output. (a) is the better end state but touches
 * hundreds of source files; (b) keeps `src/**` untouched and is deterministic. This script
 * does (b), and it does it against the parsed AST (never a regex over source text), so only
 * genuine module specifiers are rewritten — string literals in ordinary code are never touched.
 *
 * PIPELINE (per package, in workspace-dependency topological order)
 * ----------------------------------------------------------------
 *   1. Parse the package's own `tsconfig.json`, drop every non-shipping module from the emit set
 *      (tests, fixtures, test-support helpers, and explicitly unadopted implementation — see
 *      `scripts/public/source-modules.mjs` for the convention that defines "non-shipping").
 *   2. Stage the emit with `ts.createProgram`, resolving `@shellx-motion/*` imports to the
 *      already-built `dist/*.d.ts` of the dependency (via generated `paths`), so each package
 *      is typechecked against exactly the declarations it will ship.
 *   3. Repair relative specifiers in the emitted `.js` and `.d.ts`: `./x` -> `./x.js`,
 *      `./dir` -> `./dir/index.js`. Resolution is checked against files that actually exist
 *      in the staged output; an unresolvable specifier fails the build.
 *   4. For packages with a `bin`, normalise the shebang to `#!/usr/bin/env node` and mark the
 *      file executable. (`debug-server/src/cli.ts` carries a `#!/usr/bin/env tsx` shebang that
 *      is correct for source and wrong for built output.)
 *   5. Replace the package's `dist/` after the staged files, runtime assets and bins are ready.
 *
 * DEPENDENCIES: `typescript` (already a root devDependency). Nothing else — no bundler.
 *
 * CALLERS: root `pnpm build`; per-package `pnpm --filter <pkg> build` (each package's `build`
 * script delegates here with `--package <name>`); `scripts/public/verify-install.mjs`.
 *
 * USAGE
 *   node scripts/public/build.mjs                  # build every package, topological order
 *   node scripts/public/build.mjs --package NAME   # build one package (dependencies must be built)
 *   node scripts/public/build.mjs --clean          # compatibility flag; every build replaces selected output
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { isNonShippingSource } from "./source-modules.mjs";
import { assertSourceInventory } from "./packed-source-inventory.mjs";
import { assertExecutableRuntimeAsset, stagePackageOutput } from "./build-package-output.mjs";

export { assertExecutableRuntimeAsset };

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PACKAGES_DIR = join(ROOT, "packages");

/**
 * Read every workspace package that has a manifest.
 * `packages/fixtures` has no package.json and is intentionally skipped, matching pnpm.
 *
 * @returns {Array<{name: string, dir: string, manifest: any}>}
 */
function discoverPackages() {
  const found = [];
  for (const entry of readdirSync(PACKAGES_DIR).sort()) {
    const dir = join(PACKAGES_DIR, entry);
    const manifestPath = join(dir, "package.json");
    if (!statSync(dir).isDirectory() || !existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    found.push({ name: manifest.name, dir, manifest });
  }
  return found;
}

/**
 * Order packages so every workspace dependency is built before its dependents.
 *
 * @param {Array<{name: string, manifest: any}>} packages
 * @returns {Array<any>} the same objects, dependency-first
 * @throws if the workspace dependency graph contains a cycle
 */
function topologicalOrder(packages) {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const ordered = [];
  const state = new Map(); // name -> "visiting" | "done"

  const visit = (pkg, trail) => {
    const mark = state.get(pkg.name);
    if (mark === "done") return;
    if (mark === "visiting") {
      throw new Error(`Workspace dependency cycle: ${[...trail, pkg.name].join(" -> ")}`);
    }
    state.set(pkg.name, "visiting");
    for (const dep of Object.keys(pkg.manifest.dependencies ?? {})) {
      const target = byName.get(dep);
      if (target) visit(target, [...trail, pkg.name]);
    }
    state.set(pkg.name, "done");
    ordered.push(pkg);
  };

  for (const pkg of packages) visit(pkg, []);
  return ordered;
}

/**
 * Build the `paths` map used during emit so `@shellx-motion/x` resolves to the dependency's
 * built `dist/*.d.ts` rather than its `src/*.ts`.
 *
 * The dev-time `exports` in each manifest deliberately still point at `./src/*.ts` (that is
 * what keeps `pnpm typecheck`, vitest and the tsx smoke scripts running straight off source
 * with no build). During emit we must not pull a dependency's source into this package's
 * program: with `rootDir: src` that is a TS6059 "not under rootDir" error, and it would also
 * mean each package re-typechecks its dependencies' sources. Mapping to the built `.d.ts`
 * gives the shipped-artifact view instead.
 *
 * @param {Array<{name: string, dir: string, manifest: any}>} packages
 * @returns {Record<string, string[]>}
 */
function buildPathsMap(packages) {
  const paths = {};
  for (const pkg of packages) {
    const exportsField = pkg.manifest.exports;
    if (!exportsField) continue;
    const entries = typeof exportsField === "string" ? { ".": exportsField } : exportsField;
    for (const [subpath, target] of Object.entries(entries)) {
      if (typeof target !== "string" || !target.endsWith(".ts")) continue;
      const specifier = subpath === "." ? pkg.name : `${pkg.name}/${subpath.replace(/^\.\//, "")}`;
      const declaration = join(pkg.dir, target.replace(/^\.\/src\//, "dist/").replace(/\.ts$/, ".d.ts"));
      paths[specifier] = [declaration];
    }
  }
  return paths;
}

/**
 * Emit one package using its final `<dir>/dist` paths for source map generation.
 *
 * @param {{name: string, dir: string, manifest: any}} pkg
 * @param {Record<string, string[]>} paths generated `@shellx-motion/*` -> built `.d.ts` map
 * @param {ts.WriteFileCallback} writeStagedFile redirects writes into the staging directory
 * @returns {ts.Diagnostic[]} empty when the emit was clean
 */
function emitPackage(pkg, paths, writeStagedFile) {
  const configPath = join(pkg.dir, "tsconfig.json");
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile);
  if (configFile.error) return [configFile.error];

  /**
   * Overrides applied on top of the package tsconfig. These are emit-only concerns and are
   * deliberately NOT written into the checked-in tsconfigs, which stay `--noEmit` typecheck
   * configs so the fast source-only typecheck loop is unchanged.
   *
   * `inlineSources` embeds the TypeScript into the `.js.map` so published sourcemaps are
   * self-contained; `src/` is not shipped in the tarball.
   */
  const overrides = {
    noEmit: false,
    declaration: true,
    declarationMap: false,
    sourceMap: true,
    inlineSources: true,
    composite: false,
    incremental: false,
    outDir: join(pkg.dir, "dist"),
    rootDir: join(pkg.dir, "src"),
    paths
  };

  const parsed = ts.parseJsonConfigFileContent(
    configFile.config,
    ts.sys,
    pkg.dir,
    overrides,
    configPath
  );
  if (parsed.errors.length > 0) return parsed.errors;

  // Nonshipping source is still typechecked from source, but is not part of the adopted artifact.
  // Excluding it here keeps it out of tarballs; the packed-files gate asserts the manifest and the
  // shipping-import gate proves no shipped module depends on an omitted module.
  const rootNames = parsed.fileNames.filter((file) => !isNonShippingSource(relative(pkg.dir, file)));

  const program = ts.createProgram({ rootNames, options: parsed.options });
  const emitResult = program.emit(undefined, writeStagedFile);
  return [...ts.getPreEmitDiagnostics(program), ...emitResult.diagnostics];
}

/**
 * Validate package-local executable assets that are deliberately packed beside dist rather than
 * emitted by TypeScript. The enforced-untrusted shims are launched directly by renderer hosts,
 * so a missing shebang mode would turn a supposedly enforced host policy into a launch failure.
 */
function assertExecutableRuntimeAssets(pkg) {
  const launchers = pkg.name === "@shellx-motion/renderer-browser"
    ? ["enforced-untrusted-browser-launcher.mjs"]
    : pkg.name === "@shellx-motion/renderer-ffmpeg"
      ? ["enforced-untrusted-ffmpeg-launcher.mjs"]
      : [];
  for (const name of launchers) assertExecutableRuntimeAsset(pkg, join(pkg.dir, "bin", name));
}

function main() {
  const args = process.argv.slice(2);
  const packageFlag = args.indexOf("--package");
  const only = packageFlag === -1 ? null : args[packageFlag + 1];
  if (packageFlag !== -1 && (!only || only.startsWith("--"))) {
    console.error("build: --package requires a name");
    process.exitCode = 1;
    return;
  }

  const packages = discoverPackages();
  const ordered = topologicalOrder(packages);
  const paths = buildPathsMap(packages);

  const selected = only ? ordered.filter((pkg) => pkg.name === only) : ordered;
  if (only && selected.length === 0) {
    console.error(`build: unknown package "${only}"`);
    process.exit(1);
  }

  assertSourceInventory(selected);

  const started = Date.now();
  for (const pkg of selected) {
    const packageStarted = Date.now();
    assertExecutableRuntimeAssets(pkg);
    const repair = stagePackageOutput(pkg, (writeStagedFile) => {
      const diagnostics = emitPackage(pkg, paths, writeStagedFile);
      if (diagnostics.length === 0) return true;
      console.error(
        ts.formatDiagnosticsWithColorAndContext(diagnostics, {
          getCanonicalFileName: (f) => f,
          getCurrentDirectory: () => ROOT,
          getNewLine: () => "\n"
        })
      );
      console.error(`build: ${pkg.name} FAILED (${diagnostics.length} diagnostic(s))`);
      return false;
    });
    if (!repair) {
      process.exitCode = 1;
      return;
    }

    const seconds = ((Date.now() - packageStarted) / 1000).toFixed(1);
    console.log(
      `build: ${pkg.name.padEnd(34)} ${String(repair.files).padStart(4)} files, ` +
        `${String(repair.rewrites).padStart(4)} specifiers repaired  (${seconds}s)`
    );
  }

  console.log(`build: ${selected.length} package(s) in ${((Date.now() - started) / 1000).toFixed(1)}s`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();

#!/usr/bin/env node
/**
 * Fail when a module that ships is reachable from nothing.
 *
 * Source naming rules and the packed-file expectation share one classification. A test-only
 * module with an ordinary source filename could therefore be emitted and accepted by both.
 *
 * The check here does not try to guess intent from a name. It asks a question a name cannot answer:
 * starting from what the package actually publishes, can this module be reached at all? A shipping
 * module reachable from no entry point is dead code, test scaffolding, or implementation that has
 * not been adopted by a public entry point; none belongs in a tarball. The rule needs no file
 * allowlist, which would reopen the same hole one entry at a time.
 *
 * Entry points come from `package.json` (`exports`, `main`, `module`, `types`, `bin`), mapped back
 * from `dist/x.js` to `src/x.ts` where a package publishes built output. That is the same mapping
 * the build uses, so a module the build emits is a module this walk starts from.
 *
 * WITHHELD MODULES
 * -----------------
 * The question is about what is published. A working tree that is exported by an explicit path
 * selection can hold modules the selection never publishes. Such a tree may carry an optional
 * `.shipping-reachability.json` at its root, `{ "withheldBy": "<relative path>" }`, naming the
 * selection manifest; modules its `excludeWithin` decisions (`mustMatch` entries, not hygiene
 * globs) match are reported and not counted. The globs are read with the exporter's own matcher
 * (`path-glob.mjs`). A tree without the pointer file gets no allowance, so the gate is fully
 * strict there; a pointer that names a missing file or a path outside the tree is an error.
 *
 * Dependencies: typescript (for the parser), scripts/public/source-modules.mjs and
 * scripts/public/path-glob.mjs. No network, no build.
 * Primary caller: the release gate list in package.json.
 *
 * Usage: node scripts/public/shipping-reachability-gate.mjs
 */
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { globToRegExp } from "./path-glob.mjs";
import { collectModuleSpecifiers, isNonShippingSource } from "./source-modules.mjs";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE_EXTENSIONS = [".ts", ".tsx"];

/** Every `.ts`/`.tsx` under `dir`, recursively. */
function listSources(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return listSources(full);
    return /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/**
 * Resolve a relative specifier to a source file, covering the shapes this tree uses: extensionless,
 * the NodeNext `.js` spelling that means `.ts`, and a directory meaning its `index.ts`.
 */
function resolveRelative(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [];
  const jsMatch = /\.(js|jsx|mjs|cjs)$/.exec(base);
  if (jsMatch) candidates.push(base.slice(0, -jsMatch[0].length) + (jsMatch[1] === "jsx" ? ".tsx" : ".ts"));
  for (const extension of SOURCE_EXTENSIONS) candidates.push(`${base}${extension}`);
  for (const extension of SOURCE_EXTENSIONS) candidates.push(join(base, `index${extension}`));
  if (existsSync(base) && statSync(base).isFile()) candidates.push(base);
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

/** Every string in a package.json entry-point field, flattened out of nested `exports` maps. */
function entryStrings(value, found = []) {
  if (typeof value === "string") found.push(value);
  else if (Array.isArray(value)) for (const item of value) entryStrings(item, found);
  else if (value && typeof value === "object") for (const item of Object.values(value)) entryStrings(item, found);
  return found;
}

/**
 * Source files a package publishes as its public surface.
 *
 * `./dist/main.js` maps back to `src/main.ts`: a package that publishes built output still starts
 * its graph at the source the build emitted from.
 */
function entryPointsFor(packageDir) {
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const declared = ["exports", "main", "module", "types", "bin"].flatMap((field) => entryStrings(manifest[field]));
  // Package scripts are not published entry points. Start only from export declarations, so
  // source-only tooling cannot make an otherwise unreachable module appear public.
  const entries = new Set();
  for (const declaration of declared) {
    const cleaned = declaration.replace(/^\.\//, "");
    const asSource = cleaned
      .replace(/^dist\//, "src/")
      .replace(/\.d\.ts$/, ".ts")
      .replace(/\.(js|mjs|cjs)$/, ".ts");
    const resolved = resolveRelative(join(packageDir, "package.json"), `./${asSource}`);
    // A workspace `exports` map may carry a development-only subpath that `publishConfig.exports`
    // deliberately omits — `@shellx-motion/prompt`'s `./test-support` is one. Starting the walk
    // there would let scaffolding vouch for modules the published surface never reaches.
    if (resolved && !isNonShippingSource(relative(packageDir, resolved))) entries.add(resolved);
  }
  // A package that declares nothing still publishes its index; without this the walk starts nowhere
  // and every module looks unreachable, which would be a false alarm rather than a finding.
  if (entries.size === 0) {
    const fallback = resolveRelative(join(packageDir, "package.json"), "./src/index.ts");
    if (fallback) entries.add(fallback);
  }
  return [...entries];
}

/** Shipping modules reachable from `entries`, following relative imports only. */
function reachableFrom(entries, packageDir) {
  const seen = new Set();
  const stack = [...entries];
  while (stack.length > 0) {
    const file = stack.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    const sourceFile = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.ESNext,
      false,
      file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS
    );
    for (const literal of collectModuleSpecifiers(sourceFile)) {
      if (!literal.text.startsWith(".")) continue;
      const target = resolveRelative(file, literal.text);
      // A non-shipping target is the other gate's business (shipping-imports-gate), not ours.
      if (target && !isNonShippingSource(relative(packageDir, target))) stack.push(target);
    }
  }
  return seen;
}

/** Optional pointer file at a tree root; see WITHHELD MODULES above. */
export const WITHHELD_POINTER_FILE = ".shipping-reachability.json";

/**
 * Matchers for the modules the tree's selection manifest withholds, or none without a pointer file.
 *
 * @param {string} root repository root
 * @returns {RegExp[]}
 */
function withheldMatchers(root) {
  const pointerPath = join(root, WITHHELD_POINTER_FILE);
  if (!existsSync(pointerPath)) return [];
  const pointer = JSON.parse(readFileSync(pointerPath, "utf8"));
  if (!pointer || typeof pointer.withheldBy !== "string" || pointer.withheldBy.length === 0) {
    throw new Error(`${WITHHELD_POINTER_FILE}: "withheldBy" must name the selection manifest by relative path`);
  }
  const manifestPath = resolve(root, pointer.withheldBy);
  const inside = relative(resolve(root), manifestPath);
  if (inside.startsWith("..") || isAbsolute(inside)) {
    throw new Error(`${WITHHELD_POINTER_FILE}: "withheldBy" must stay inside the tree`);
  }
  if (!existsSync(manifestPath)) throw new Error(`${WITHHELD_POINTER_FILE}: ${pointer.withheldBy} does not exist`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  return (Array.isArray(manifest.excludeWithin) ? manifest.excludeWithin : [])
    .filter((entry) => entry && entry.mustMatch === true && typeof entry.glob === "string")
    .map((entry) => globToRegExp(entry.glob));
}

/**
 * Find shipping modules no package entry point reaches.
 *
 * @param {string} [root] repository root; defaults to this checkout
 * @returns {{ inspected: number, withheld: string[], orphans: string[] }} `orphans` are
 *          repository-relative paths; `withheld` are the ones left out of the count because the
 *          tree's selection manifest withholds them.
 */
export function inspectShippingReachability(root = DEFAULT_ROOT) {
  const packagesDir = join(root, "packages");
  const withheldBy = withheldMatchers(root);
  const orphans = [];
  const withheld = [];
  let inspected = 0;

  for (const entry of readdirSync(packagesDir).sort()) {
    const packageDir = join(packagesDir, entry);
    if (!statSync(packageDir).isDirectory() || !existsSync(join(packageDir, "package.json"))) continue;

    const sources = listSources(join(packageDir, "src"))
      .filter((file) => !isNonShippingSource(relative(packageDir, file)));
    const shipping = [];
    for (const file of sources) {
      const repositoryPath = relative(root, file).split("\\").join("/");
      if (withheldBy.some((pattern) => pattern.test(repositoryPath))) withheld.push(repositoryPath);
      else shipping.push(file);
    }
    if (shipping.length === 0) continue;

    const reachable = reachableFrom(entryPointsFor(packageDir), packageDir);
    inspected += shipping.length;
    for (const file of shipping) {
      if (!reachable.has(file)) orphans.push(relative(root, file));
    }
  }
  return { inspected, withheld, orphans };
}

function main() {
  const { inspected, withheld, orphans } = inspectShippingReachability();
  if (orphans.length > 0) {
    console.error(`Shipping modules reachable from no entry point (${orphans.length}):`);
    for (const orphan of orphans) console.error(`  ${orphan}`);
    console.error("");
    console.error("Each of these is built and packed, but nothing a consumer can import leads to it.");
    console.error("That means it is dead code, unnamed test scaffolding, or implementation not yet adopted.");
    console.error("Delete it, wire it to a real entry point, or place retained pre-adoption work under");
    console.error("the nonshipping unadopted/** convention so it stops being built and packed.");
    process.exit(1);
  }
  console.log(`shipping-reachability: OK — ${inspected} shipping module(s), all reachable from a package entry point.`);
  if (withheld.length > 0) {
    console.log(`shipping-reachability: ${withheld.length} module(s) withheld by ${WITHHELD_POINTER_FILE} were not counted.`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) main();

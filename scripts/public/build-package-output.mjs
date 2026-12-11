/** Verify fresh package output before publishing it to dist. */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { collectModuleSpecifiers } from "./source-modules.mjs";
import { copyClosedFiles, sourceInventory } from "./packed-source-inventory.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Relative specifier suffixes that already resolve under Node ESM and must be left alone. */
const RESOLVED_EXTENSIONS = [".js", ".mjs", ".cjs", ".json", ".node", ".css", ".wasm"];

/**
 * Recursively list files under `dir` matching one of `suffixes`.
 *
 * @param {string} dir
 * @param {string[]} suffixes
 * @returns {string[]} absolute paths
 */
function listFiles(dir, suffixes) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, suffixes));
    else if (suffixes.some((suffix) => entry.name.endsWith(suffix))) out.push(full);
  }
  return out;
}

/**
 * Rewrite extensionless relative specifiers in a package's emitted output so Node's ESM
 * resolver can follow them.
 *
 * Resolution is checked against the emitted `dist/` tree itself — the same files Node will
 * see — rather than being inferred from the source layout. A `.d.ts` is repaired against its
 * sibling `.js` (they are emitted as a pair), which is also what a `NodeNext` consumer of the
 * declarations needs: `./x.js` resolves to `./x.d.ts`.
 *
 * @param {string} stagedDir
 * @param {string} distDir final output path used in diagnostics
 * @returns {{files: number, rewrites: number, unresolved: string[]}}
 */
function repairSpecifiers(stagedDir, distDir) {
  const files = listFiles(stagedDir, [".js", ".d.ts"]);
  const unresolved = [];
  let rewrites = 0;

  for (const file of files) {
    const original = readFileSync(file, "utf8");
    const isDeclaration = file.endsWith(".d.ts");
    const sourceFile = ts.createSourceFile(
      file,
      original,
      ts.ScriptTarget.ESNext,
      /* setParentNodes */ true,
      isDeclaration ? ts.ScriptKind.TS : ts.ScriptKind.JS
    );

    const edits = [];
    for (const literal of collectModuleSpecifiers(sourceFile)) {
      const specifier = literal.text;
      if (!specifier.startsWith(".")) continue;
      if (RESOLVED_EXTENSIONS.some((ext) => specifier.endsWith(ext))) continue;

      const target = resolve(dirname(file), specifier);
      let replacement = null;
      if (existsSync(`${target}.js`)) replacement = `${specifier}.js`;
      else if (existsSync(join(target, "index.js"))) replacement = `${specifier}/index.js`;

      if (replacement === null) {
        const outputFile = join(distDir, relative(stagedDir, file));
        unresolved.push(`${relative(ROOT, outputFile)}: ${specifier}`);
        continue;
      }
      // Splice inside the quotes, so the original quote style survives untouched.
      edits.push({ start: literal.getStart(sourceFile) + 1, end: literal.getEnd() - 1, replacement });
    }

    if (edits.length === 0) continue;
    let text = original;
    for (const edit of edits.sort((a, b) => b.start - a.start)) {
      text = text.slice(0, edit.start) + edit.replacement + text.slice(edit.end);
    }
    writeFileSync(file, text);
    rewrites += edits.length;
  }

  return { files: files.length, rewrites, unresolved };
}

/**
 * Make a built `bin` entry directly executable.
 *
 * Two things are needed and neither can come from `tsc`: a Node shebang (source either has
 * none, or has `#!/usr/bin/env tsx` which is right for source and wrong for `dist`), and the
 * executable bit. When a shebang has to be prepended, the file gains a line, so the paired
 * sourcemap gets one leading `;` group to shift every mapping down by one line and stay honest.
 *
 * @param {string} file absolute path to an emitted bin entry
 */
function prepareBinEntry(file) {
  const text = readFileSync(file, "utf8");
  if (text.startsWith("#!")) {
    const newlineIndex = text.indexOf("\n");
    writeFileSync(file, `#!/usr/bin/env node${text.slice(newlineIndex === -1 ? text.length : newlineIndex)}`);
  } else {
    writeFileSync(file, `#!/usr/bin/env node\n${text}`);
    const mapFile = `${file}.map`;
    if (existsSync(mapFile)) {
      const map = JSON.parse(readFileSync(mapFile, "utf8"));
      map.mappings = `;${map.mappings}`;
      writeFileSync(mapFile, JSON.stringify(map));
    }
  }
  chmodSync(file, 0o755);
}

/**
 * Copy runtime assets that must exist inside an installed package. The Workbench docs remain
 * single-sourced in docs/public; the build mirrors them into dist so an installed debug-server
 * never reaches outside its package looking for the repository tree.
 */
function copyPackageRuntimeAssets(pkg, distDir) {
  if (pkg.name !== "@shellx-motion/debug-server") return;
  const { docs, problems } = sourceInventory(pkg);
  if (problems.length) throw new Error(`build: source inventory failed:\n${problems.join("\n")}`);
  copyClosedFiles(ROOT, distDir, ["docs/public"], docs);
}

/**
 * Assert a repository-owned launcher is a regular file. Only POSIX hosts use its executable bit.
 * @param {{name: string}} pkg
 * @param {string} launcher
 * @param {NodeJS.Platform} platform
 */
export function assertExecutableRuntimeAsset(pkg, launcher, platform = process.platform) {
  if (!existsSync(launcher)) throw new Error(`build: ${pkg.name} runtime launcher is missing: ${relative(ROOT, launcher)}`);
  const facts = statSync(launcher);
  const missingPosixExecutableBit = platform !== "win32" && (facts.mode & 0o111) === 0;
  if (!facts.isFile() || missingPosixExecutableBit) {
    throw new Error(`build: ${pkg.name} runtime launcher must be a source executable: ${relative(ROOT, launcher)}`);
  }
}

/** Prepare and verify one package before replacing its previous output on the same filesystem. */
export function stagePackageOutput(pkg, emit) {
  const distDir = join(pkg.dir, "dist");
  const stagingRoot = mkdtempSync(join(pkg.dir, ".build-"));
  const stagedDir = join(stagingRoot, "dist");
  const previousDir = join(stagingRoot, "previous-dist");
  let retainPrevious = false;

  const stagedPath = (file) => {
    const suffix = relative(distDir, file);
    if (!suffix || suffix === ".." || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) {
      throw new Error(`build: ${pkg.name} output must be inside dist: ${relative(ROOT, file)}`);
    }
    return join(stagedDir, suffix);
  };

  try {
    mkdirSync(stagedDir);
    // Keep TypeScript's logical output paths stable so maps still refer to src after the rename.
    if (!emit((file, text, bom) => ts.sys.writeFile(stagedPath(file), text, bom))) return null;
    copyPackageRuntimeAssets(pkg, stagedDir);
    const repair = repairSpecifiers(stagedDir, distDir);
    if (repair.unresolved.length > 0) {
      console.error(`build: ${pkg.name} has unresolvable relative imports in its output:`);
      for (const entry of repair.unresolved) console.error(`  ${entry}`);
      return null;
    }

    for (const target of Object.values(pkg.manifest.bin ?? {})) {
      const binFile = resolve(pkg.dir, target);
      if (dirname(binFile) === join(pkg.dir, "bin")) {
        // A checked-in launcher ships beside dist and must already be ready to run.
        assertExecutableRuntimeAsset(pkg, binFile);
        if (!/^#!\/usr\/bin\/env node\r?\n/.test(readFileSync(binFile, "utf8"))) {
          throw new Error(`build: ${pkg.name} source bin must have a Node shebang: ${relative(ROOT, binFile)}`);
        }
        continue;
      }
      const stagedBin = stagedPath(binFile);
      if (!existsSync(stagedBin)) {
        console.error(`build: ${pkg.name} bin target missing after emit: ${relative(ROOT, binFile)}`);
        return null;
      }
      prepareBinEntry(stagedBin);
    }

    let hasPrevious = false;
    try {
      renameSync(distDir, previousDir);
      hasPrevious = true;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    try {
      renameSync(stagedDir, distDir);
    } catch (error) {
      if (hasPrevious) {
        try {
          renameSync(previousDir, distDir);
        } catch (restoreError) {
          // Keep the backup available if the filesystem also prevents restoration.
          retainPrevious = true;
          throw new AggregateError([error, restoreError], `build: previous output retained at ${previousDir}`);
        }
      }
      throw error;
    }
    return repair;
  } finally {
    if (!retainPrevious) rmSync(stagingRoot, { recursive: true, force: true });
  }
}

/**
 * Keep package modules small enough to expose coherent extraction boundaries.
 *
 * Package source modules and shipped Workbench scripts are governed. New production
 * modules receive the default cap. Only named, existing legacy hotspots may use
 * a non-growth baseline while their extraction work is staged separately.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const PACKAGE_MODULE = /^packages\/[^/]+\/src\/.+\.(?:[cm]?[jt]sx?)$/;
const WORKBENCH_DIRECTORY = "packages/debug-server/workbench";
const WORKBENCH_SCRIPT = /\.(?:[cm]?js|jsx)$/;
const TEST_MODULE = /\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/;

const DEFAULT_LIMITS = Object.freeze({
  production: 350,
  test: 600
});

// Tighter caps preserve extracted boundaries. The named raised caps cover existing
// fixtures or source awaiting extraction and use measured line counts.
const REVIEWED_LIMITS = new Map([
  ["packages/debug-api/src/command-metadata.ts", 200],
  ["packages/debug-api/src/command-metadata-shared.ts", 200],
  ["packages/debug-api/src/domains/agent-plan-arguments.ts", 200],
  ["packages/debug-api/src/domains/enum-error.ts", 200],
  ["packages/actions/src/catalog-surface-commands.ts", 200],
  ["packages/adapters-html/src/index.ts", 300],
  ["packages/debug-server/src/websocket-frame.ts", 200],
  ["packages/renderer-browser/src/index.fixtures-text.ts", 393], // Shared text renderer test fixtures.
  ["packages/core/src/capability-cards.ts", 399], // Temporary cap pending capability card extraction.
  ["packages/core/src/validate-schemas.ts", 200],
  ["packages/core/src/motion-density.ts", 394], // Temporary cap pending analysis extraction.
  ["packages/cli/src/help-command.ts", 200],
  ["packages/cli/src/browser-workflow-decode.ts", 200],
  ["packages/cli/src/entry-point.ts", 100],
  ["packages/cli/src/retired-options.ts", 100],
  ["packages/cli/src/main.test-support.ts", 385], // Shared CLI test harness.
  ["packages/cli/src/main.fixtures-packages.ts", 501], // Shared CLI package test fixtures.
  ["packages/renderer-ffmpeg/src/report-redaction.ts", 200],
  ["packages/core/src/executable-trust.ts", 250],
  ["packages/core/src/playwright-browser-cache.ts", 250],
  ["packages/renderer-browser/src/browser-screenshot-integrity.ts", 180],
  ["packages/connectors/src/ffprobe-readback.test-support.ts", 200],
  ["packages/debug-api/src/ffprobe-readback.test-support.ts", 200],
  ["packages/debug-api/src/caller-boundary.ts", 200],
  ["packages/debug-api/src/receipt-raw-prompt-purge.ts", 200],
  ["packages/debug-api/src/receipt-store-discovery.ts", 200],
  ["packages/debug-api/src/prompt-reentry-fence.test.ts", 300],
  ["packages/debug-api/src/receipt-expiry-purge.test.ts", 300],
  ["packages/debug-api/src/agent-revision-contact-sheet-fence.test.ts", 300],
  ["packages/debug-server/src/sdk-route.ts", 200],
  ["packages/debug-server/src/sdk-transport-fence.test.ts", 300],
  ["packages/debug-server/src/receipts-root-declaration.test.ts", 300],
  ["packages/sdk/src/local-debug-context.ts", 150],
  ["packages/sdk/src/types.ts", 285],
  ["packages/sdk/src/local.test.ts", 491],
  ["packages/sdk/src/local-keyframe-edits.test.ts", 300]
]);

// Existing oversized files are explicit non-growth baselines, not a pattern or directory-wide
// exemption. A newly added path cannot inherit one of these values.
const LEGACY_NON_GROWTH_BASELINES = new Map([
  ["packages/core/src/adapter-diagnostics.ts", 1_489],
  ["packages/core/src/capabilities.ts", 452],
  ["packages/core/src/types.ts", 755],
  ["packages/core/src/validate.ts", 4_974],
  ["packages/core/src/timeline.ts", 5_644],
  ["packages/core/src/timeline.test.ts", 5_605],
  ["packages/renderer-browser/src/index.ts", 4_629],
  ["packages/renderer-native/src/index.ts", 1_301],
  ["packages/renderer-browser/src/index.test.ts", 6_389],
  ["packages/actions/src/catalog.ts", 2_849],
  ["packages/actions/src/catalog.test.ts", 1_494],
  ["packages/sdk/src/local.ts", 1_098],
  ["packages/debug-server/src/index.ts", 1_478],
  ["packages/debug-api/src/command-metadata-core.ts", 739],
  ["packages/debug-api/src/index.ts", 9_885],
  ["packages/debug-api/src/index.test.ts", 24_176],
  ["packages/cli/src/main.ts", 7_309],
  ["packages/cli/src/main.test.ts", 17_894],
  ["packages/adapters-cut/src/index.test.ts", 1_007],
  ["packages/adapters-cut/src/index.ts", 1_096],
  ["packages/adapters-html/src/index.test.ts", 731],
  ["packages/adapters-otio/src/index.ts", 769],
  ["packages/adapters-script/src/index.test.ts", 805],
  ["packages/adapters-script/src/index.ts", 1_130],
  ["packages/agent-runtime/src/index.test.ts", 738],
  ["packages/agent-runtime/src/index.ts", 1_113],
  ["packages/connectors/src/canvas-to-mp4.test.ts", 789],
  ["packages/connectors/src/template-to-cut.ts", 616],
  ["packages/core/src/agent-job.ts", 551],
  ["packages/core/src/artifact-handle.ts", 622],
  ["packages/core/src/bounded-markup.ts", 682],
  ["packages/core/src/capabilities.test.ts", 1_757],
  ["packages/core/src/chart-template.ts", 454],
  ["packages/core/src/data.ts", 466],
  ["packages/core/src/generated/job-status.ts", 482], // Generated from the canonical job-status schema under ADR-0207.
  ["packages/core/src/integration-protocol.ts", 369],
  ["packages/core/src/keyframe-readability.ts", 446],
  ["packages/core/src/package-archive.ts", 657],
  ["packages/core/src/package.ts", 555],
  ["packages/core/src/quality.ts", 760],
  ["packages/core/src/receipts.ts", 428],
  ["packages/core/src/review-bundle.ts", 485],
  ["packages/core/src/schema.test.ts", 4_030],
  ["packages/core/src/source-import.ts", 674],
  ["packages/core/src/tracking-analysis.ts", 782],
  ["packages/core/src/tracking-solver.ts", 633],
  ["packages/debug-api/src/domains/authoring-tracking.ts", 617],
  ["packages/debug-api/src/domains/authoring-vector-package.ts", 455],
  ["packages/debug-api/src/domains/capabilities.ts", 481],
  ["packages/debug-api/src/domains/integration-browser-workflow.ts", 518],
  ["packages/debug-api/src/domains/integration.ts", 665],
  ["packages/debug-api/src/domains/package-edit-transaction.ts", 512],
  ["packages/debug-api/src/domains/render-quality-check.ts", 400],
  ["packages/debug-api/src/domains/router.test.ts", 1_478],
  ["packages/debug-api/src/domains/timeline-controls.ts", 373],
  ["packages/debug-api/src/domains/timeline-layer-create-args.ts", 401],
  ["packages/debug-api/src/domains/timeline-layers-structural.ts", 360],
  ["packages/debug-api/src/domains/workspace.ts", 424],
  ["packages/debug-server/src/index.test.ts", 1_091],
  ["packages/debug-server/src/workbench-update.ts", 569],
  ["packages/prompt/src/index.test.ts", 2_456],
  ["packages/prompt/src/index.ts", 605],
  ["packages/renderer-ffmpeg/src/index.test.ts", 3_818],
  ["packages/renderer-ffmpeg/src/index.ts", 3_594],
  ["packages/renderer-native/src/index.test.ts", 4_234],
  // Shipped Workbench controllers and shared readers awaiting extraction.
  ["packages/debug-server/workbench/about.js", 371],
  ["packages/debug-server/workbench/docs.js", 361],
  ["packages/debug-server/workbench/history.js", 620],
  ["packages/debug-server/workbench/markdown.js", 495],
  ["packages/debug-server/workbench/receipt-card.js", 405],
  ["packages/debug-server/workbench/workbench.js", 1_520],
]);

// These non-package files were intentionally governed before the package-directory defaults
// existed; retain their existing caps without widening this gate to every documentation file.
const OTHER_GOVERNED_LIMITS = new Map([
  ["skill/shellx-motion/SKILL.md", 350],
  ["skill/shellx-motion/references/cli.md", 500],
  ["scripts/public/render-smoke-status.ts", 350],
  ["scripts/public/package-corpus-validate-gate.ts", 350]
]);

function parseRoot(args) {
  if (args.length === 0) return repositoryRoot;
  if (args.length === 2 && args[0] === "--root") return resolve(args[1]);
  throw new Error("usage: node scripts/public/module-size-gate.mjs [--root <repository-root>]");
}

function lineCount(contents) {
  return contents.endsWith("\n") ? contents.split("\n").length - 1 : contents.split("\n").length;
}

function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

function walkFiles(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .sort((left, right) => compareCodeUnits(left.name, right.name))
    .flatMap((entry) => {
      const entryPath = resolve(directory, entry.name);
      if (entry.isDirectory()) return walkFiles(entryPath);
      return entry.isFile() ? [entryPath] : [];
    });
}

function packageModules(root) {
  const packagesRoot = resolve(root, "packages");
  if (!existsSync(packagesRoot)) return [];
  return readdirSync(packagesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((left, right) => compareCodeUnits(left.name, right.name))
    .flatMap((entry) => walkFiles(resolve(packagesRoot, entry.name, "src")))
    .map((file) => relative(root, file).split(sep).join("/"))
    .filter((file) => PACKAGE_MODULE.test(file));
}

function defaultLimitFor(relativePath) {
  return PACKAGE_MODULE.test(relativePath) && TEST_MODULE.test(relativePath)
    ? DEFAULT_LIMITS.test
    : DEFAULT_LIMITS.production;
}

function limitFor(relativePath) {
  return REVIEWED_LIMITS.get(relativePath)
    ?? LEGACY_NON_GROWTH_BASELINES.get(relativePath)
    ?? OTHER_GOVERNED_LIMITS.get(relativePath)
    ?? defaultLimitFor(relativePath);
}

const root = parseRoot(process.argv.slice(2));
const workbenchScripts = walkFiles(resolve(root, WORKBENCH_DIRECTORY))
  .filter((file) => WORKBENCH_SCRIPT.test(file))
  .map((file) => relative(root, file).split(sep).join("/"));
const governedFiles = new Set([...packageModules(root), ...workbenchScripts]);
for (const relativePath of OTHER_GOVERNED_LIMITS.keys()) {
  if (existsSync(resolve(root, relativePath))) governedFiles.add(relativePath);
}

const failures = [];
// External roots are sparse fixtures, so only the installed gate's own checkout must
// have every named path. Present fixtures still have to satisfy their named limits.
if (root === repositoryRoot) {
  for (const limits of [REVIEWED_LIMITS, LEGACY_NON_GROWTH_BASELINES, OTHER_GOVERNED_LIMITS]) {
    for (const relativePath of limits.keys()) {
      if (!governedFiles.has(relativePath)) failures.push(`${relativePath}: exception path is missing from the gate`);
    }
  }
}

for (const relativePath of [...governedFiles].sort()) {
  const lines = lineCount(readFileSync(resolve(root, relativePath), "utf8"));
  const limit = limitFor(relativePath);
  const defaultLimit = defaultLimitFor(relativePath);
  if (lines > limit) {
    failures.push(`${relativePath}: ${lines} lines exceeds ${limit}`);
  } else if (!OTHER_GOVERNED_LIMITS.has(relativePath) && limit > defaultLimit && lines <= defaultLimit) {
    failures.push(`${relativePath}: remove raised cap because ${lines} lines fit within the default limit of ${defaultLimit}`);
  } else {
    console.log(`PASS ${relativePath}: ${lines}/${limit}`);
  }
}

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
}

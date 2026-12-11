/**
 * Deterministic contract for the CI files that actionlint/YAML parsing alone cannot prove:
 * every action ref is immutable, fork PRs do not use pull_request_target, and the new host and
 * security lanes retain their deliberately narrow scopes.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const workflows = new Map([
  ["verify", ".github/workflows/verify.yml"],
  ["host verification", ".github/workflows/host-verify.yml"],
  ["dependency review", ".github/workflows/dependency-review.yml"],
  ["CodeQL", ".github/workflows/codeql.yml"],
  ["SBOM", ".github/workflows/sbom.yml"]
]);
const expectedActionPins = new Map([
  ["actions/checkout", "3d3c42e5aac5ba805825da76410c181273ba90b1"],
  ["pnpm/action-setup", "73e46992e05b19abd31f2f3c20e0e7370d762115"],
  ["actions/setup-node", "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce"],
  ["actions/upload-artifact", "cf430e030ddbb5b0abf93d22962f4752f3646cd9"],
  ["actions/dependency-review-action", "bbc44d14a204704ccc493733616cd1e93a0321ec"],
  ["github/codeql-action/init", "819595899d1cfe1cc8699600736abce75d59edb3"],
  ["github/codeql-action/analyze", "819595899d1cfe1cc8699600736abce75d59edb3"]
]);

const failures = [];
const contents = new Map([...workflows].map(([name, file]) => [name, readFileSync(resolve(root, file), "utf8")]));

function requireText(name, text, expected) {
  if (!text.includes(expected)) failures.push(`${name}: missing ${JSON.stringify(expected)}`);
}

function forbidText(name, text, forbidden) {
  if (text.includes(forbidden)) failures.push(`${name}: must not contain ${JSON.stringify(forbidden)}`);
}

function forbidWorkflowKey(name, text, key) {
  if (new RegExp(`^\\s*${key}:`, "m").test(text)) failures.push(`${name}: must not declare ${key}`);
}

function requireOnlyTopLevelPermissions(name, text, expected) {
  const block = /^permissions:\n((?: {2}[a-z-]+:\s*[^\n]+\n?)*)/m.exec(text)?.[1];
  if (!block) {
    failures.push(`${name}: must declare top-level permissions`);
    return;
  }
  const actual = [...block.matchAll(/^ {2}([a-z-]+):\s*(\S+)\s*$/gm)].map((match) => `${match[1]}:${match[2]}`);
  if (actual.length !== expected.length || actual.some((entry, index) => entry !== expected[index])) {
    failures.push(`${name}: top-level permissions must be exactly ${expected.join(", ")}`);
  }
  if (/^ {4}permissions:/m.test(text)) failures.push(`${name}: must not widen permissions at job level`);
}

for (const [name, text] of contents) {
  forbidWorkflowKey(name, text, "pull_request_target");
  for (const reference of text.matchAll(/\buses:\s*([^\s#]+)/g)) {
    const [action, ref] = reference[1].split("@");
    if (!/^[a-f0-9]{40}$/.test(ref ?? "")) {
      failures.push(`${name}: ${action} must use a 40-character immutable SHA`);
      continue;
    }
    const expected = expectedActionPins.get(action);
    if (expected !== ref) failures.push(`${name}: ${action} must use the reviewed SHA`);
  }
}

for (const [name, text] of contents) {
  if (text.includes("actions/checkout@")) requireText(name, text, "persist-credentials: false");
}

const host = contents.get("host verification");
requireText("host verification", host, "os: windows-latest");
requireText("host verification", host, "os: macos-latest");
requireText("host verification", host, "pnpm run typecheck");
requireText("host verification", host, "pnpm run build");
requireText("host verification", host, "pnpm run contracts:check");
requireText("host verification", host, "node-version: 24.24.0");
requireText("host verification", host, "cd packages/core");
requireText("host verification", host, 'for test_file in "${focused_tests[@]}"');
requireText("host verification", host, '[[ ! -f "$test_file" ]]');
requireText("host verification", host, 'pnpm exec vitest run --testTimeout=45000 "$test_file"');
forbidText("host verification", host, "--passWithNoTests");
requireText("host verification", host, "src/windows-job-object.test.ts");
requireText("host verification", host, "src/path-contract.test.ts");
requireText("host verification", host, "src/package-id-path-safety.test.ts");
forbidText("host verification", host, "SHELLX_MOTION_BROWSER");

const verify = contents.get("verify");
requireText("verify", verify, "timeout-minutes: 60");
requireText("verify", verify, "SHELLX_MOTION_BROWSER: /usr/bin/google-chrome");
requireText("verify", verify, "run: pnpm test");
requireText("verify", verify, "name: Linux verification");
requireText("verify", verify, "run: pnpm run build:verify");
const { scripts } = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
if (scripts["build:verify"] !== "node scripts/public/shipping-reachability-gate.mjs && node scripts/public/verify-install.mjs") {
  failures.push("verify: build:verify must run source reachability before install verification");
}
for (const [name, text] of contents) {
  for (const match of text.matchAll(/\bpnpm\s+run\s+([A-Za-z0-9][A-Za-z0-9:_.-]*)/g)) {
    if (!Object.hasOwn(scripts, match[1])) failures.push(`${name}: undeclared package script ${match[1]}`);
  }
}

const dependencyReview = contents.get("dependency review");
requireText("dependency review", dependencyReview, "contents: read");
requireText("dependency review", dependencyReview, "fail-on-severity: high");

const codeql = contents.get("CodeQL");
requireText("CodeQL", codeql, "actions: read");
requireText("CodeQL", codeql, "contents: read");
requireText("CodeQL", codeql, "security-events: write");
requireText("CodeQL", codeql, "languages: javascript-typescript");
requireText("CodeQL", codeql, "build-mode: none");
requireText("CodeQL", codeql, "queries: security-extended");

const sbom = contents.get("SBOM");
requireText("SBOM", sbom, "contents: read");
requireOnlyTopLevelPermissions("SBOM", sbom, ["contents:read"]);
requireText("SBOM", sbom, "pnpm run sbom:check");
requireText("SBOM", sbom, "pnpm run sbom:generate -- --out \"$RUNNER_TEMP/shellx-motion.cdx.json\"");
requireText("SBOM", sbom, "if-no-files-found: error");
requireText("SBOM", sbom, "include-hidden-files: false");
requireText("SBOM", sbom, "retention-days: 14");
forbidText("SBOM", sbom, "pnpm install");

const dependabot = readFileSync(resolve(root, ".github/dependabot.yml"), "utf8");
requireText("Dependabot", dependabot, "package-ecosystem: npm");
requireText("Dependabot", dependabot, "package-ecosystem: github-actions");

if (failures.length > 0) {
  console.error(failures.join("\n"));
  process.exitCode = 1;
} else {
  console.log(`PASS CI workflow contract: ${workflows.size} workflows and Dependabot are pinned and scoped`);
}

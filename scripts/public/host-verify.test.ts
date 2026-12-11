import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");
const workflow = readFileSync(resolve(root, ".github/workflows/host-verify.yml"), "utf8");
const step = workflow.split("      - name: Focused host-safe core tests\n")[1];
const command = step.split("        run: |\n")[1].trimEnd();
const present = "src/path-contract.test.ts";
const missing = "src/missing-focused-host-test.test.ts";

function runFocusedStep(tests: string) {
  return spawnSync("bash", ["-e", "-o", "pipefail", "-c", command], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, FOCUSED_TESTS: tests }
  });
}

// The hosted Windows job selects Git Bash explicitly. A local Windows checkout may lack it.
describe.skipIf(process.platform === "win32")("focused host workflow step", () => {
  it.each([missing, `${present} ${missing}`])("fails when a selected path is missing (%s)", (tests) => {
    const result = runFocusedStep(tests);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`Missing focused host test: ${missing}`);
  });

  it("runs every selected test file", () => {
    const result = runFocusedStep(`${present} src/package-id-path-safety.test.ts`);
    expect(result.status).toBe(0);
    // Vitest may colour its summary (for example under a service manager or CI); compare plain text.
    expect(stripVTControlCharacters(result.stdout).match(/Test Files\s+1 passed \(1\)/g)).toHaveLength(2);
  });
});

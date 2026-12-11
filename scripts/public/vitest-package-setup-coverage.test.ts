import { existsSync, realpathSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { resolveConfig } from "vitest/node";
import { defaultMotionConnectorJobBindingRoot } from "../../packages/core/src/connector-job-binding-journal";
import { defaultCoordinatorRoot } from "../../packages/core/src/job-coordinator-support";
import { defaultMotionJobIdentityClaimRoot } from "../../packages/core/src/job-identity-claim-store";
import { defaultMotionJobLeaseRoot, defaultMotionRuntimeRoot } from "../../packages/core/src/job-lease-root";
import { defaultMotionJobRecordRoot } from "../../packages/core/src/job-registry";
import { defaultMotionRenderAdmissionRoot } from "../../packages/core/src/render-admission-store";
import { defaultMotionRenderPlanRoot } from "../../packages/core/src/render-plan-store";

const SETUP_FILE = "../../scripts/public/vitest-setup-job-stores.ts";

describe("workspace Vitest fixture setup", () => {
  it("wires every test-bearing package to the canonical test fixture setup", async () => {
    const packagesRoot = new URL("../../packages/", import.meta.url);
    const entries = await readdir(packagesRoot, { withFileTypes: true });
    const missing: string[] = [];

    for (const entry of entries.filter((candidate) => candidate.isDirectory())) {
      const packageRoot = new URL(`${entry.name}/`, packagesRoot);
      const manifest = JSON.parse(await readFile(new URL("package.json", packageRoot), "utf8")) as {
        scripts?: { test?: unknown };
      };
      if (typeof manifest.scripts?.test !== "string") continue;
      const config = await readFile(new URL("vitest.config.ts", packageRoot), "utf8").catch(() => "");
      if (!config.includes(SETUP_FILE)) missing.push(entry.name);
    }

    expect(missing).toEqual([]);
  });

  it.each(["core", "renderer-browser"])("gives direct %s runs the same 45-second test budget", async (name) => {
    const root = fileURLToPath(new URL(`../../packages/${name}/`, import.meta.url));
    const { vitestConfig } = await resolveConfig({ root });
    expect(vitestConfig.testTimeout).toBe(45_000);
  });

  it("keeps POSIX fixtures under project-owned scratch rather than trusting the ambient temp root", async () => {
    const setup = await readFile(new URL("./vitest-setup-job-stores.ts", import.meta.url), "utf8");

    expect(setup).toContain("hasAtomicCowAuthority(canonicalTempRoot)");
    expect(setup).toContain('join(projectRoot, ".scratch", "tests")');
    expect(setup).toContain("mkdtempSync(join(fixtureParent, \"vitest-\"))");
    expect(setup).toContain("SHELLX_MOTION_TEST_IPC_TMPDIR");
    expect(setup).not.toContain('process.env.TMPDIR = realpathSync(tmpdir())');
    expect(setup).not.toContain('from "@shellx-motion/core"');
  });

  it.each(["inherited", "unset"])("isolates default job stores and restores %s store overrides", async (environment) => {
    const workspace = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
    const storeOverrides = [
      "SHELLX_MOTION_RUNTIME_ROOT", "SHELLX_MOTION_JOB_COORDINATOR_ROOT",
      "SHELLX_MOTION_LEASE_ROOT", "SHELLX_MOTION_JOB_RECORD_ROOT",
    ];
    const readOverrides = () => Object.fromEntries(
      [...storeOverrides, "TMPDIR", "TEMP", "TMP", "SHELLX_MOTION_TEST_IPC_TMPDIR"]
        .map((key) => [key, process.env[key]])
    );
    for (const key of storeOverrides) {
      // These paths only serve as sentinels. Resolving defaults must never create them.
      vi.stubEnv(key, environment === "inherited" ? join(workspace, "sentinel", key) : undefined);
    }
    const inherited = readOverrides();
    let teardown: (() => void) | undefined;
    vi.resetModules();
    vi.doMock("vitest", () => ({ afterAll: (cleanup: () => void) => { teardown = cleanup; } }));
    try {
      await import("./vitest-setup-job-stores");
      const fixtureRoot = dirname(defaultMotionJobLeaseRoot());
      const coordinator = join(fixtureRoot, "coordinator");
      expect.soft(fixtureRoot.startsWith(`${workspace}${sep}`)).toBe(true);
      expect.soft({
        runtime: defaultMotionRuntimeRoot(),
        coordinator: defaultCoordinatorRoot(),
        leases: defaultMotionJobLeaseRoot(),
        records: defaultMotionJobRecordRoot(),
        plans: defaultMotionRenderPlanRoot(),
        admissions: defaultMotionRenderAdmissionRoot(),
        claims: defaultMotionJobIdentityClaimRoot(),
        connectorBindings: defaultMotionConnectorJobBindingRoot(),
      }).toEqual({
        runtime: join(fixtureRoot, "runtime"),
        coordinator,
        leases: join(fixtureRoot, "leases"),
        records: join(fixtureRoot, "records"),
        plans: join(coordinator, "render-plans"),
        admissions: join(coordinator, "render-admissions"),
        claims: join(coordinator, "job-identity-claims"),
        connectorBindings: join(coordinator, "connector-job-bindings"),
      });

      expect(teardown).toBeTypeOf("function");
      teardown?.();
      teardown = undefined;
      expect.soft(existsSync(fixtureRoot)).toBe(false);
      expect(readOverrides()).toEqual(inherited);
    } finally {
      teardown?.();
      vi.doUnmock("vitest");
      vi.unstubAllEnvs();
    }
  });
});

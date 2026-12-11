/**
 * Give each test file private job stores. Implicit defaults also reach this root from child
 * processes, so tests cannot discover the user's jobs or leave retained records in live stores.
 */
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";

const inheritedEnvironment = {
  TMPDIR: process.env.TMPDIR,
  TEMP: process.env.TEMP,
  TMP: process.env.TMP,
  SHELLX_MOTION_TEST_IPC_TMPDIR: process.env.SHELLX_MOTION_TEST_IPC_TMPDIR,
  SHELLX_MOTION_RUNTIME_ROOT: process.env.SHELLX_MOTION_RUNTIME_ROOT,
  SHELLX_MOTION_JOB_COORDINATOR_ROOT: process.env.SHELLX_MOTION_JOB_COORDINATOR_ROOT,
  SHELLX_MOTION_LEASE_ROOT: process.env.SHELLX_MOTION_LEASE_ROOT,
  SHELLX_MOTION_JOB_RECORD_ROOT: process.env.SHELLX_MOTION_JOB_RECORD_ROOT,
};
let privateFixtureTempRoot: string | undefined;
// macOS exposes its temporary directory through /var even though the canonical path is
// /private/var. Normalize that spelling before deciding whether the host path can safely carry
// test fixtures, so the normal macOS route stays covered when its full ancestor topology is safe.
const canonicalTempRoot = realpathSync(tmpdir());
const projectRoot = realpathSync(join(dirname(fileURLToPath(import.meta.url)), "..", ".."));
// Store placement is independent of the ambient temp directory, even when it can carry fixtures.
const root = mkdtempSync(join(projectRoot, ".shellx-motion-test-jobs-"));

afterAll(() => {
  for (const [name, value] of Object.entries(inheritedEnvironment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
  if (privateFixtureTempRoot) rmSync(privateFixtureTempRoot, { recursive: true, force: true });
});

// Keep a short, pre-run host temporary route available only to test subprocess IPC. A checkout
// worktree can be long enough for tsx's Unix-domain socket pathname to exceed the kernel limit;
// test fixtures stay under the governed root below, while explicit child-process helpers opt into
// this marker only for their compiler/control socket.
process.env.SHELLX_MOTION_TEST_IPC_TMPDIR = inheritedEnvironment.TMPDIR
  ?? inheritedEnvironment.TEMP
  ?? inheritedEnvironment.TMP
  ?? canonicalTempRoot;
if (process.platform === "win32") {
  // A normal user TEMP can inherit write authority from another local principal. Motion correctly
  // refuses that route, so each file owns a private fixture root below the already admitted
  // checkout instead of weakening native DACL admission for tests. afterAll removes the whole root.
  process.env.TEMP = root;
  process.env.TMP = root;
} else if (!hasAtomicCowAuthority(canonicalTempRoot)) {
  // A sticky temp directory can still be owned by a principal with authority over our entries.
  // Use a project-owned private scratch child when atomic COW authority is absent, while keeping
  // the platform's canonical temp spelling after the override.
  const fixtureParent = join(projectRoot, ".scratch", "tests");
  mkdirSync(fixtureParent, { recursive: true, mode: 0o700 });
  privateFixtureTempRoot = mkdtempSync(join(fixtureParent, "vitest-"));
  process.env.TMPDIR = realpathSync(privateFixtureTempRoot);
} else {
  process.env.TMPDIR = canonicalTempRoot;
}

process.env.SHELLX_MOTION_RUNTIME_ROOT = join(root, "runtime");
process.env.SHELLX_MOTION_JOB_COORDINATOR_ROOT = join(root, "coordinator");
process.env.SHELLX_MOTION_LEASE_ROOT = join(root, "leases");
process.env.SHELLX_MOTION_JOB_RECORD_ROOT = join(root, "records");

/**
 * Keep the runner's fixture decision aligned with Core's ordinary POSIX COW admission without
 * importing Core into its own every-package Vitest bootstrap. A source test may use the
 * checkout-scoped host anchor; an ambient temporary route must stand on its complete ancestry.
 */
function hasAtomicCowAuthority(path: string): boolean {
  if (typeof process.getuid !== "function") return true;
  const uid = process.getuid();
  let current = resolve(path);
  for (;;) {
    let facts: ReturnType<typeof lstatSync>;
    try {
      facts = lstatSync(current);
    } catch {
      return false;
    }
    if (!facts.isDirectory() || facts.isSymbolicLink()) return false;
    if (facts.uid !== uid && facts.uid !== 0) return false;
    const mode = Number(facts.mode);
    if ((mode & 0o022) !== 0 && (mode & 0o1000) === 0) return false;
    if (current === parse(current).root) return true;
    current = dirname(current);
  }
}

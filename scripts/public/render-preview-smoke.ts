import { join, resolve } from "node:path";
import { runCli } from "../../packages/cli/src/main";
import { createPrivateRepoScratchRun } from "./repo-scratch.mjs";

const repoRoot = resolve(import.meta.dirname, "../..");
const runRoot = await createPrivateRepoScratchRun(repoRoot, "preview-smoke");
const result = await runCli(["preview", join(repoRoot, "fixtures/packages/lower-third"), "--out", runRoot]);

console.log(JSON.stringify({ ...result, runRoot }));
if (!result.ok) process.exitCode = 1;

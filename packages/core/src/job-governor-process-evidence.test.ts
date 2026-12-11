import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { LocalMotionJobGovernor, sumBoundedProcessTreeRss } from "./job-governor";
import { validateProcessContainmentEvidence, type LocalMotionProcessContainmentEvidence } from "./job-governor-evidence";
import { UNHURRIED, useGovernorFixture } from "./job-governor.test-support";

describe("local Motion job governor process evidence", () => {
  const fixture = useGovernorFixture();

  it("aborts a watched process tree above the RSS budget", async () => {
    const governor = new LocalMotionJobGovernor(UNHURRIED, {
      freeScratchBytes: async () => 1_000,
      processTreeRssBytes: async () => 65 * 1024 * 1024,
    });
    await expect(governor.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async ({ signal, watchProcess }) => {
      watchProcess(42);
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    })).rejects.toMatchObject({
      code: "job_rss_limit_exceeded",
      evidence: { state: "rss_limit_exceeded", peakProcessTreeRssBytes: 65 * 1024 * 1024, watchedProcessCount: 1 },
    });
  });

  it("records one validated trusted process-containment mode in job evidence", async () => {
    const governor = new LocalMotionJobGovernor(UNHURRIED, { freeScratchBytes: async () => 1_000 });
    const result = await governor.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async ({ scratchRoot, reportProcessContainment }) => {
      expect(scratchRoot).toBe(join(fixture.root, "scratch"));
      reportProcessContainment({
        schema: "shellx-motion/process-containment@1",
        mode: "windows-job-object",
        status: "enforced",
        killTree: true,
        memoryLimit: "job-commit",
        maxJobMemoryBytes: 512 * 1024 * 1024,
        maxActiveProcesses: 64,
        launcher: { kind: "powershell-csharp", sha256: "a".repeat(64) },
      });
      return "ok";
    });

    expect(result.evidence.processContainment).toEqual({
      schema: "shellx-motion/process-containment@1",
      mode: "windows-job-object",
      status: "enforced",
      killTree: true,
      memoryLimit: "job-commit",
      maxJobMemoryBytes: 512 * 1024 * 1024,
      maxActiveProcesses: 64,
      launcher: { kind: "powershell-csharp", sha256: "a".repeat(64) },
    });
  });

  it("records requested runtime sandbox evidence without claiming enforcement", async () => {
    const governor = new LocalMotionJobGovernor(UNHURRIED, { freeScratchBytes: async () => 1_000 });
    const result = await governor.run({ lane: "browser", operation: "preview.frame", scratchRoot: fixture.scratchRoot }, async ({ reportSandbox }) => {
      reportSandbox({
        schema: "shellx-motion/runtime-sandbox@1",
        provider: "chromium",
        status: "requested",
        scope: "browser-process",
      });
      return "ok";
    });

    expect(result.evidence.sandbox).toEqual({
      schema: "shellx-motion/runtime-sandbox@1",
      provider: "chromium",
      status: "requested",
      scope: "browser-process",
    });
  });

  it("records Playwright's default Chromium sandbox opt-out with its explicit reason", async () => {
    const governor = new LocalMotionJobGovernor(UNHURRIED, { freeScratchBytes: async () => 1_000 });
    const result = await governor.run({ lane: "browser", operation: "preview.frame", scratchRoot: fixture.scratchRoot }, async ({ reportSandbox }) => {
      reportSandbox({
        schema: "shellx-motion/runtime-sandbox@1",
        provider: "chromium",
        status: "disabled",
        scope: "browser-process",
        reasonCode: "playwright_default_no_sandbox",
      });
      return "ok";
    });

    expect(result.evidence.sandbox).toEqual({
      schema: "shellx-motion/runtime-sandbox@1",
      provider: "chromium",
      status: "disabled",
      scope: "browser-process",
      reasonCode: "playwright_default_no_sandbox",
    });
  });

  it("records a concrete Linux Bubblewrap profile only with its complete enforcement evidence", async () => {
    const governor = new LocalMotionJobGovernor(UNHURRIED, { freeScratchBytes: async () => 1_000 });
    const result = await governor.run({ lane: "browser", operation: "preview.frame", scratchRoot: fixture.scratchRoot }, async ({ reportSandbox }) => {
      reportSandbox({
        schema: "shellx-motion/runtime-sandbox@1",
        provider: "linux-bubblewrap",
        status: "enforced",
        scope: "browser-process",
        launcher: { path: "/opt/shellx-motion/enforced-untrusted-browser-launcher.mjs", sha256: "b".repeat(64) },
        interpreter: { path: "/usr/bin/node", sha256: "c".repeat(64) },
        executable: { path: "/usr/bin/bwrap", sha256: "a".repeat(64), version: "bubblewrap 0.9.0" },
        policy: {
          network: "denied",
          packageFilesystem: "read-only",
          writableFilesystem: "isolated-tmpfs-root-and-browser-profile",
          process: "new-pid-namespace",
          capabilities: "dropped",
          seccomp: "not-configured",
        },
      });
      return "ok";
    });

    expect(result.evidence.sandbox).toMatchObject({
      provider: "linux-bubblewrap",
      status: "enforced",
      launcher: { path: "/opt/shellx-motion/enforced-untrusted-browser-launcher.mjs", sha256: "b".repeat(64) },
      interpreter: { path: "/usr/bin/node", sha256: "c".repeat(64) },
      executable: { path: "/usr/bin/bwrap", sha256: "a".repeat(64) },
      policy: { network: "denied", packageFilesystem: "read-only", writableFilesystem: "isolated-tmpfs-root-and-browser-profile" },
    });
  });

  it("rejects invalid or duplicate runtime sandbox reports", async () => {
    const governor = new LocalMotionJobGovernor(UNHURRIED, { freeScratchBytes: async () => 1_000 });
    await expect(governor.run({ lane: "browser", operation: "preview.frame", scratchRoot: fixture.scratchRoot }, async ({ reportSandbox }) => {
      reportSandbox({
        schema: "shellx-motion/runtime-sandbox@1",
        provider: "chromium",
        status: "disabled",
        scope: "browser-process",
        reasonCode: "trusted_host_opt_out",
      });
      reportSandbox({
        schema: "shellx-motion/runtime-sandbox@1",
        provider: "chromium",
        status: "requested",
        scope: "browser-process",
      });
    })).rejects.toThrow("already reported");

    await expect(governor.run({ lane: "browser", operation: "preview.frame", scratchRoot: fixture.scratchRoot }, async ({ reportSandbox }) => {
      reportSandbox({
        schema: "shellx-motion/runtime-sandbox@1",
        provider: "chromium",
        status: "disabled",
        scope: "browser-process",
      });
    })).rejects.toThrow("requires an explicit truthful reason");
  });

  it("rejects invalid or duplicate containment reports before they can rewrite evidence", async () => {
    const governor = new LocalMotionJobGovernor(UNHURRIED, { freeScratchBytes: async () => 1_000 });
    await expect(governor.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async ({ reportProcessContainment }) => {
      reportProcessContainment({
        schema: "shellx-motion/process-containment@1",
        mode: "unix-process-group",
        status: "enforced",
        killTree: true,
        memoryLimit: "rss-monitor",
      });
      reportProcessContainment({
        schema: "shellx-motion/process-containment@1",
        mode: "direct-child",
        status: "fallback",
        killTree: false,
        memoryLimit: "none",
      });
    })).rejects.toThrow("already reported");

    await expect(governor.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async ({ reportProcessContainment }) => {
      reportProcessContainment({
        schema: "shellx-motion/process-containment@1",
        mode: "windows-job-object",
        status: "fallback",
        killTree: false,
        memoryLimit: "none",
      });
    })).rejects.toThrow("must report enforced tree kill, native limits, and launcher identity");

    await expect(governor.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async ({ reportProcessContainment }) => {
      reportProcessContainment({
        schema: "shellx-motion/process-containment@1",
        mode: "windows-taskkill-fallback",
        status: "fallback",
        killTree: true,
        memoryLimit: "rss-monitor",
      });
    })).rejects.toThrow("must report a reasoned tree-kill fallback");

    await expect(governor.run({ lane: "browser", operation: "preview.frame", scratchRoot: fixture.scratchRoot }, async ({ reportProcessContainment }) => {
      reportProcessContainment({
        schema: "shellx-motion/process-containment@1",
        mode: "cooperative-browser-session",
        status: "enforced",
        killTree: true,
        memoryLimit: "rss-monitor",
        reasonCode: "worker_process_unavailable",
      });
    })).rejects.toThrow("must report PID-unavailable fallback close");
  });

  it("checks native containment limits and launcher identity before retaining them", () => {
    const evidence = {
      schema: "shellx-motion/process-containment@1",
      mode: "windows-job-object",
      status: "enforced",
      killTree: true,
      memoryLimit: "job-commit",
      maxJobMemoryBytes: 64 * 1024 * 1024,
      maxActiveProcesses: 1,
      launcher: { kind: "powershell-csharp", sha256: "a".repeat(64) },
    } satisfies LocalMotionProcessContainmentEvidence;
    expect(validateProcessContainmentEvidence(evidence)).toEqual(evidence);
    expect(() => validateProcessContainmentEvidence({ ...evidence, maxJobMemoryBytes: evidence.maxJobMemoryBytes - 1 }))
      .toThrow("Motion process containment memory limit is invalid.");
    expect(() => validateProcessContainmentEvidence({ ...evidence, maxActiveProcesses: 0 }))
      .toThrow("Motion process containment active-process limit is invalid.");
    expect(() => validateProcessContainmentEvidence({ ...evidence, launcher: { ...evidence.launcher, sha256: "" } }))
      .toThrow("Motion process containment launcher identity is invalid.");
  });

  it("sums only one bounded process family for cross-platform RSS inspection", () => {
    expect(sumBoundedProcessTreeRss([
      { pid: 10, parentPid: 1, rssBytes: 100 },
      { pid: 11, parentPid: 10, rssBytes: 200 },
      { pid: 12, parentPid: 11, rssBytes: 300 },
      { pid: 99, parentPid: 1, rssBytes: 9_999 },
      { pid: "invalid", parentPid: 10, rssBytes: 50 }
    ], 10)).toBe(600);
    expect(() => sumBoundedProcessTreeRss([
      { pid: 10, parentPid: 1, rssBytes: 100 },
      { pid: 11, parentPid: 10, rssBytes: 200 },
      { pid: 12, parentPid: 11, rssBytes: 300 }
    ], 10, 2)).toThrow("Motion process tree exceeds the 2-process inspection budget.");
  });

  it("fails closed with a distinct code when RSS inspection itself is unavailable", async () => {
    const governor = new LocalMotionJobGovernor(UNHURRIED, {
      freeScratchBytes: async () => 1_000,
      processTreeRssBytes: async () => { throw new Error("private host detail"); },
    });
    await expect(governor.run({ lane: "ffmpeg", operation: "render.final", scratchRoot: fixture.scratchRoot }, async ({ signal, watchProcess }) => {
      watchProcess(42);
      await new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    })).rejects.toMatchObject({
      code: "job_rss_inspection_failed",
      message: "Motion job RSS inspection failed.",
      evidence: { state: "failed" },
    });
  });
});

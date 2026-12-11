import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadMotionPackage } from "@shellx-motion/core";
import { expect, it, vi } from "vitest";
import { browserExecutableCandidates, createMotionBrowserRenderSession } from "./index";

it("refuses a missing browser pin before launching a substitute", async () => {
  const root = await mkdtemp(join(tmpdir(), "shellx-motion-browser-missing-pin-"));
  vi.stubEnv("SHELLX" + "_MOTION_BROWSER", join(root, "missing-chrome.exe"));
  vi.stubEnv("PLAYWRIGHT" + "_BROWSERS_PATH", root);
  vi.stubEnv("HOME", root);
  vi.stubEnv("LOCALAPPDATA", root);
  const launchBrowser = vi.fn(async () => { throw new Error("Unexpected browser launch"); });
  try {
    const pkg = await loadMotionPackage(resolve("../../fixtures/packages/lower-third"));
    expect(browserExecutableCandidates()).toEqual([]);
    await expect(createMotionBrowserRenderSession(pkg, { launchBrowser }))
      .rejects.toThrow(/SHELLX_MOTION_BROWSER is set to .*missing-chrome\.exe.*no file exists there/s);
    expect(launchBrowser).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

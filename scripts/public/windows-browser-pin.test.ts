import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { loadMotionPackage } from "../../packages/core/src/package";
import { launchOwnedBrowserSession } from "../../packages/renderer-browser/src/browser-owned-session-launch";
import { probeMotionTool } from "../../packages/renderer-ffmpeg/src/index";

const files = vi.hoisted(() => ({
  localPin: "C:\\fixture\\chrome.exe",
  driveLessPin: "\\fixture\\chrome.exe",
  statSync: vi.fn()
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  files.statSync.mockImplementation(actual.statSync);
  return { ...actual, statSync: files.statSync };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  files.statSync.mockReset();
});

it("reports and forwards an anchored Windows override and refuses a drive-less override before launch", async () => {
  const pkg = await loadMotionPackage(fileURLToPath(new URL("../../fixtures/packages/web-card/", import.meta.url)));

  vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  vi.stubEnv("SHELLX" + "_MOTION_BROWSER", files.localPin);
  // Model both spellings as existing if stat is called. No host paths are probed in either case.
  files.statSync.mockImplementation((path) => {
    if (path === files.localPin || path === files.driveLessPin) return { isFile: () => true };
    throw new Error("Missing browser fixture");
  });
  const runner = vi.fn(async () => ({ exitCode: 0, stdout: "Chromium 1.0", stderr: "" }));
  const launchReached = new Error("Browser launch boundary reached");
  const launchBrowser = vi.fn(async () => { throw launchReached; });
  const input = {
    motion: pkg.motion,
    packageRoot: pkg.root,
    chromiumArgs: [],
    networkAccessRequested: false,
    enforcedUntrustedExecution: false,
    launchBrowser
  };

  await expect(probeMotionTool("chromium", runner)).resolves.toMatchObject({
    source: "override", resolvedFrom: files.localPin, status: "ready"
  });
  expect(runner).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ executable: files.localPin }));
  await expect(launchOwnedBrowserSession(input)).rejects.toBe(launchReached);
  expect(launchBrowser).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ executablePath: files.localPin }));

  vi.stubEnv("SHELLX" + "_MOTION_BROWSER", files.driveLessPin);
  runner.mockClear();
  launchBrowser.mockClear();
  files.statSync.mockClear();
  await expect(probeMotionTool("chromium", runner)).resolves.toMatchObject({
    source: "override", resolvedFrom: files.driveLessPin, status: "broken", problem: expect.stringMatching(/no drive letter/)
  });
  await expect(launchOwnedBrowserSession(input)).rejects.toThrow(/no drive letter/);
  expect(runner).not.toHaveBeenCalled();
  expect(launchBrowser).not.toHaveBeenCalled();
  expect(files.statSync).not.toHaveBeenCalled();
});

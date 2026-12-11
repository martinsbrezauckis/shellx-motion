import { afterEach, describe, expect, it, vi } from "vitest";
import {
  browserExecutableCandidates,
  findMotionBrowserExecutable,
  motionBrowserExecutableVerificationProblem,
  motionBrowserOverrideProblem,
  resolveMotionBrowserExecutable
} from "./browser-executable";

const statSync = vi.hoisted(() => vi.fn(() => { throw new Error("Missing browser fixture"); }));

vi.mock("node:fs", async (importOriginal) => ({
  ...await importOriginal<typeof import("node:fs")>(),
  statSync
}));

afterEach(() => {
  statSync.mockClear();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function pinBrowser(platform: NodeJS.Platform, pin: string): void {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
  vi.stubEnv("SHELLX" + "_MOTION_BROWSER", pin);
}

describe("browser pin anchoring", () => {
  it.each([
    "/opt/google/chrome/chrome",
    "/chrome.exe",
    "\\opt\\google\\chrome\\chrome.exe",
    "\\chrome.exe",
    "\\\\server",
    "\\\\server\\"
  ])("rejects a drive-less Windows pin before stat (%s)", (pin) => {
    pinBrowser("win32", pin);

    expect(findMotionBrowserExecutable()).toBe(null);
    expect(browserExecutableCandidates()).toEqual([]);
    const problem = motionBrowserOverrideProblem();
    expect(problem).toContain(JSON.stringify(pin));
    expect(problem).toMatch(/no drive letter/);
    const location = resolveMotionBrowserExecutable();
    expect(location).toEqual({ executable: pin, source: "override", problem });
    expect(motionBrowserExecutableVerificationProblem(location)).toBe(problem);
    expect(statSync).not.toHaveBeenCalled();
  });

  it.each([
    "C:\\fixture\\chrome.exe",
    "d:\\fixture\\chrome.exe",
    "C:/fixture/chrome.exe",
    "\\\\fixture\\share\\chrome.exe",
    "//fixture/share/chrome.exe",
    "\\\\?\\C:\\fixture\\chrome.exe"
  ])("checks existence for a Windows drive or share pin (%s)", (pin) => {
    pinBrowser("win32", pin);

    expect(motionBrowserOverrideProblem()).toMatch(/no file exists there/);
    // The Windows shape check may accept UNC. Only the test double sees the share name.
    expect(statSync.mock.calls).toEqual([[pin]]);
  });

  it.each(["chrome.exe", ".\\chrome.exe", "bin\\chrome.exe", "C:chrome.exe"])(
    "rejects a relative Windows pin before stat (%s)", (pin) => {
      pinBrowser("win32", pin);

      expect(motionBrowserOverrideProblem()).toMatch(/not an absolute path/);
      expect(statSync).not.toHaveBeenCalled();
    }
  );

  it.each(["linux", "darwin"] as const)("checks only absolute %s pins on disk", (platform) => {
    const absolute = "/fixture/chromium";
    pinBrowser(platform, absolute);
    expect(motionBrowserOverrideProblem()).toMatch(/no file exists there/);
    expect(statSync.mock.calls).toEqual([[absolute]]);
    statSync.mockClear();

    for (const relative of ["chrome", "./chrome", "C:\\chrome.exe"]) {
      vi.stubEnv("SHELLX" + "_MOTION_BROWSER", relative);
      expect(motionBrowserOverrideProblem()).toMatch(/not an absolute path/);
    }
    expect(statSync).not.toHaveBeenCalled();
  });
});

/**
 * browser-executable.ts — ONE answer to "where is Chromium on this machine?", for every surface.
 *
 * ROLE
 * ----
 * Motion's default frame lane rasterizes through a real Chrome/Chromium. Motion does not ship one:
 * the dependency is `playwright-core`, which — unlike `playwright` — deliberately downloads no
 * browser. So Chromium is an external tool exactly like FFmpeg is, and it has to be discoverable by
 * two different callers:
 *
 *   - `@shellx-motion/renderer-browser`, which LAUNCHES the executable; and
 *   - `@shellx-motion/renderer-ffmpeg`'s platform-requirements probe, which REPORTS on it before
 *     any work starts (`shellx-motion doctor`, `motion.platform.requirements`).
 *
 * Those two must resolve the identical binary. A readiness probe with its own copy of the candidate
 * list is how a green pre-flight and a failing render coexist — the exact defect this module exists
 * to make structurally impossible. The list lives HERE, in core, because core is the one package
 * both of them already depend on: renderer-ffmpeg depends only on `@shellx-motion/core`, and having
 * it reach into renderer-browser (a `playwright-core` dependent) to ask a filesystem question would
 * invert the layering and drag a browser driver into the encoder's dependency closure.
 *
 * RESOLUTION ORDER (and why)
 * --------------------------
 *   1. `SHELLX_MOTION_BROWSER` — an explicit path, the same escape hatch `SHELLX_MOTION_FFMPEG`
 *      gives the encoder. It is a PIN: set and unusable, nothing else is considered.
 *   2. Playwright's browser cache, highest build number first, restricted to directories this
 *      machine's own user or root controls. `playwright-browser-cache.ts` owns that step; read its
 *      header before changing what the scan accepts.
 *   3. Well-known system installs per platform.
 *
 * WHAT THIS MODULE SELECTS GETS SPAWNED
 * -------------------------------------
 * The resolved path is executed, and it is executed by the LOWEST-privilege surface Motion has:
 * `motion.platform.requirements` is `permission: "read_motion", mutates: false`, the tier an agent
 * is told is a safe read-only pre-flight. Which is why exactly one of the three sources above is
 * gated by the trust rule, and the other two deliberately are not:
 *
 *   - THE CACHE IS GATED. Its directory NAMES are attacker-supplied, its location comes from a
 *     third-party variable (`PLAYWRIGHT_BROWSERS_PATH`) commonly aimed at a shared CI/Docker/NFS
 *     cache, and a world-writable shared cache is a SUPPORTED Playwright deployment rather than a
 *     broken machine. So "a directory exists there" says nothing about who created it.
 *
 *   - THE PIN IS NOT. An operator naming a path IS the authority. Gating it would disable the
 *     escape hatch in exactly the situation it exists for — a browser in an unusual place.
 *
 *   - {@link systemBrowserCandidates} IS NOT. It is a hard-coded allowlist per platform; nobody
 *     can add an entry to it. A writable `/usr/bin` or `C:\Program Files` is a machine that is
 *     already lost, and a mode check there would instead produce false "no browser" reports on
 *     legitimate hosts whose uids are remapped (rootless containers). That reasoning holds only for
 *     a path that is absolute AND administrator-controlled on the platform it is checked on, which
 *     is why the list is chosen per platform rather than merged (see the list's own comment).
 *
 * Existence on disk is otherwise the whole test, because it is exactly the test the launcher
 * applies. Nothing here consults PATH: a bare command name that PATH can resolve but
 * {@link findMotionBrowserExecutable} would not select would make the probe answer about a browser
 * the renderer will never launch.
 *
 * DEPENDENCIES / CALLERS
 * ----------------------
 * `./playwright-browser-cache`, `node:fs` / `node:path` / `node:process` only, so it stays usable
 * from a failure path. Primary callers: `renderer-browser`'s launcher and `renderer-ffmpeg`'s
 * `probeMotionTool`.
 */
import { statSync } from "node:fs";
import { isAbsolute, posix, win32 } from "node:path";
import { scanPlaywrightBrowserCache, type MotionBrowserCacheRefusal } from "./playwright-browser-cache";
import type { MotionToolSource } from "./receipts";

export type { MotionBrowserCacheRefusal } from "./playwright-browser-cache";

/** The env var that pins an explicit Chrome/Chromium, mirroring `SHELLX_MOTION_FFMPEG`. */
export const MOTION_BROWSER_OVERRIDE_ENV_VAR = "SHELLX_MOTION_BROWSER";

/**
 * Well-known install locations, checked after an override and after Playwright's cache — ONLY the
 * ones for the platform Motion is running on.
 *
 * One merged list was a planting route. On Windows a POSIX path is not absent but re-rooted:
 * `/usr/bin/google-chrome` resolves against the current drive as `C:\usr\bin\google-chrome`,
 * and a standard Windows account may create folders at a drive root, so another local user could
 * plant the "browser" that `doctor` and every render then run as you — ahead of a real Chrome in
 * Program Files, because the POSIX entries came first. On Linux and macOS the reverse held:
 * `C:\Program Files\...` is a RELATIVE name there, resolved against whatever directory Motion was
 * started in. Each list below therefore holds only paths that are absolute and administrator-
 * controlled on its own platform.
 *
 * Every entry is absolute on its platform. That is load-bearing: {@link resolveMotionBrowserExecutable}
 * falls back to the first absolute candidate when nothing exists, so that the readiness probe always
 * has a target whose spawn is guaranteed to fail rather than one PATH might quietly satisfy.
 *
 * Windows lists only the machine-wide Chrome folders. A per-user Chrome lives under the profile's
 * AppData, whose access control this runtime cannot verify (the same reason the Playwright cache is
 * refused there); such a browser is used only through an explicit `SHELLX_MOTION_BROWSER` pin.
 */
const LINUX_SYSTEM_BROWSER_CANDIDATES: readonly string[] = [
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser"
];
const MACOS_SYSTEM_BROWSER_CANDIDATES: readonly string[] = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"
];
const WINDOWS_SYSTEM_BROWSER_CANDIDATES: readonly string[] = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"
];

/** The well-known system installs Motion checks on `platform` (default: this one). */
export function systemBrowserCandidates(platform: NodeJS.Platform = process.platform): readonly string[] {
  if (platform === "win32") return WINDOWS_SYSTEM_BROWSER_CANDIDATES;
  if (platform === "darwin") return MACOS_SYSTEM_BROWSER_CANDIDATES;
  return LINUX_SYSTEM_BROWSER_CANDIDATES;
}

/** What `SHELLX_MOTION_BROWSER` currently means. */
type BrowserOverride =
  | { kind: "unset" }
  | { kind: "usable"; executable: string }
  /** Set, but Motion will not use it AND will not substitute anything else. */
  | { kind: "unusable"; value: string; problem: string };

/**
 * How a pin is anchored.
 *
 * `anchored` names one place regardless of the current drive or directory. `driveless` is rooted
 * but has no drive: on Windows `/opt/google/chrome/chrome` is not a POSIX path but a name RE-ROOTED
 * at the current drive, `C:\opt\google\chrome\chrome`, and a standard account may create folders
 * at a drive root, so another local user could plant the program Motion then runs as you (the same
 * route the per-platform system list closes). `relative` depends on the current directory or PATH.
 *
 * On Windows only a drive path (`X:\...`, `X:/...`) or a UNC share path (`\\server\share\...`, which
 * also covers the `\\?\` extended forms) is anchored. `platform` is a parameter so the judgement is
 * decided by the platform Motion runs on, never by which `node:path` flavour a test host loaded.
 */
type PinAnchor = "anchored" | "driveless" | "relative";

const WINDOWS_DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const WINDOWS_UNC_SHARE_PATH = /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+/;

function classifyBrowserPin(value: string, platform: NodeJS.Platform): PinAnchor {
  if (platform !== "win32") return posix.isAbsolute(value) ? "anchored" : "relative";
  if (WINDOWS_DRIVE_PATH.test(value) || WINDOWS_UNC_SHARE_PATH.test(value)) return "anchored";
  // Rooted without a drive (`/opt/...`, `\chrome.exe`, a UNC prefix with no share), or relative
  // (`chrome.exe`, `.\chrome.exe`, and the drive-relative `C:chrome.exe`).
  return win32.isAbsolute(value) ? "driveless" : "relative";
}

/**
 * Read and judge the `SHELLX_MOTION_BROWSER` pin.
 *
 * A pin that cannot be used FAILS CLOSED. Falling through to the cache scan meant a one-character
 * typo silently launched a different browser and reported `source: "path"` — indistinguishable, in
 * the doctor output, from a machine with no override at all, and the delivery mechanism that turned
 * a planted cache entry into an execution. An operator who names a path is entitled to be told that
 * path was not usable.
 *
 * Trimming happens HERE, once. Two readers that trimmed differently is why a whitespace-padded
 * value could never match the resolved executable and quietly degraded to `source: "path"`.
 */
function readBrowserOverride(platform: NodeJS.Platform = process.platform): BrowserOverride {
  const value = process.env[MOTION_BROWSER_OVERRIDE_ENV_VAR]?.trim();
  if (!value) return { kind: "unset" };
  // A relative value is resolved against the CWD by `existsSync` and against PATH by `spawn`
  // (`shell: false`), so the probe and the launcher would disagree about what `./chrome` even
  // names — and `./chrome` would run a binary out of whatever directory Motion happened to start
  // in. Refused rather than normalised: guessing which of the two the operator meant IS the
  // ambiguity, so picking one is not a resolution of it.
  const anchor = classifyBrowserPin(value, platform);
  if (anchor === "relative") {
    return {
      kind: "unusable",
      value,
      problem: `${MOTION_BROWSER_OVERRIDE_ENV_VAR} is set to ${JSON.stringify(value)}, which is not an absolute path.`
        + " Motion will not guess whether that means a file in the current directory or a name on PATH, and it"
        + " will not fall back to another browser while a pin is set. Set it to an absolute path, or unset it."
    };
  }
  // The same fail-closed refusal, for the other half of "absolute": see PinAnchor.
  if (anchor === "driveless") {
    return {
      kind: "unusable",
      value,
      problem: `${MOTION_BROWSER_OVERRIDE_ENV_VAR} is set to ${JSON.stringify(value)}, which has no drive letter.`
        + " On Windows Motion would resolve it against the current drive, in a folder other local accounts may be"
        + " able to create, and run whatever it finds there. It will not do that, and it will not fall back to"
        + " another browser while a pin is set. Set it to a drive path such as"
        + " C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe or a UNC path"
        + " (\\\\server\\share\\...), or unset it."
    };
  }
  if (!isUsableExecutable(value)) {
    return {
      kind: "unusable",
      value,
      problem: `${MOTION_BROWSER_OVERRIDE_ENV_VAR} is set to ${JSON.stringify(value)}, and no file exists there.`
        + " Motion will not silently launch a different browser instead. Correct the path, or unset the variable"
        + " to use the browsers this machine already has."
    };
  }
  return { kind: "usable", executable: value };
}

/**
 * Whether a candidate is something Motion could actually spawn.
 *
 * `statSync` rather than `existsSync`: a directory satisfies "exists" and then fails the spawn with
 * an error that describes nothing.
 */
function isUsableExecutable(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Every path Motion will consider, in preference order.
 *
 * @returns Candidate executables. Existence is NOT checked here — callers decide whether they want
 *   the first that exists (the launcher) or a spawn target regardless (the readiness probe).
 *   EMPTY when `SHELLX_MOTION_BROWSER` is set to something unusable: a pin that cannot be honoured
 *   removes every other candidate rather than promoting one, so this list never describes a browser
 *   Motion would in fact decline to launch.
 */
export function browserExecutableCandidates(): string[] {
  const override = readBrowserOverride();
  if (override.kind === "unusable") return [];
  return [
    ...(override.kind === "usable" ? [override.executable] : []),
    ...scanPlaywrightBrowserCache().candidates,
    ...systemBrowserCandidates()
  ];
}

/**
 * The Chrome/Chromium Motion would launch right now.
 *
 * @returns The first candidate that exists on disk, or null when this machine has none — including
 *   when a `SHELLX_MOTION_BROWSER` pin is set and unusable, in which case
 *   {@link motionBrowserOverrideProblem} says why.
 */
export function findMotionBrowserExecutable(): string | null {
  return browserExecutableCandidates().find(isUsableExecutable) ?? null;
}

/**
 * Why Motion is refusing to consider any browser at all, or null when it is not refusing.
 *
 * Exists so the launcher's "no browser found" error can name the pin it was told to use, instead of
 * printing the same sentence a machine with no browser and no pin would get — which reads as "set
 * SHELLX_MOTION_BROWSER" to someone who just did.
 */
export function motionBrowserOverrideProblem(): string | null {
  const override = readBrowserOverride();
  return override.kind === "unusable" ? override.problem : null;
}

/**
 * Playwright cache directories the trust rule declined, for a diagnostic.
 *
 * A security refusal that produces a silent "no browser found" sends a CI user to reinstall a
 * browser they already have — into the same rejected cache. Recomputed on each call: it is only
 * consulted from failure paths, never in a loop.
 */
export function untrustedMotionBrowserCaches(): MotionBrowserCacheRefusal[] {
  return scanPlaywrightBrowserCache().refusals;
}

/** A resolved probe target: what to run, and how it was found. Shaped like the FFmpeg resolver's. */
export interface MotionBrowserExecutableLocation {
  executable: string;
  source: MotionToolSource;
  /** Present only when `executable` came from the auto-discovered Playwright cache. */
  autoDiscoveredCache?: true;
  /**
   * Set ONLY when `SHELLX_MOTION_BROWSER` is set to something Motion cannot use.
   *
   * Its presence means the answer is final and negative: nothing was spawned, nothing else was
   * considered, and `executable` is the rejected pin itself so a report can name it. A caller that
   * probes tools must treat this as `broken` from an `override` source rather than running the
   * executable — see `probeMotionTool` in `@shellx-motion/renderer-ffmpeg`.
   */
  problem?: string;
}

/**
 * What the readiness probe should spawn, whether or not a browser is installed.
 *
 * When nothing exists this still returns a path — the first ABSOLUTE candidate — so the probe can
 * report `missing` from a real spawn failure through the caller's runner seam, exactly as the
 * FFmpeg probe does, instead of needing a second, differently-shaped code path.
 *
 * The one case that does NOT get a spawn target is an unusable pin, which returns `problem`
 * instead. Spawning something else there would answer about a browser the operator did not ask for.
 */
export function resolveMotionBrowserExecutable(): MotionBrowserExecutableLocation {
  const override = readBrowserOverride();
  if (override.kind === "unusable") {
    return { executable: override.value, source: "override", problem: override.problem };
  }
  const cacheCandidates = scanPlaywrightBrowserCache().candidates;
  const candidates: Array<{ executable: string; autoDiscoveredCache?: true }> = [
    ...(override.kind === "usable" ? [{ executable: override.executable }] : []),
    ...cacheCandidates.map((executable) => ({ executable, autoDiscoveredCache: true as const })),
    ...systemBrowserCandidates().map((executable) => ({ executable }))
  ];
  const selected = candidates.find((candidate) => isUsableExecutable(candidate.executable))
    ?? candidates.find((candidate) => isAbsolute(candidate.executable))
    ?? { executable: systemBrowserCandidates()[0]! };
  return {
    executable: selected.executable,
    source: override.kind === "usable" && selected.executable === override.executable ? "override" : "path",
    ...(selected.autoDiscoveredCache ? { autoDiscoveredCache: true as const } : {})
  };
}

/**
 * Revalidate a browser immediately before a caller gives it to a process-creation API.
 *
 * Node and Playwright expose a pathname rather than an open executable descriptor, so they cannot
 * make the final check and `exec` one indivisible operation. The cache is therefore rescanned at
 * each repository-native process boundary; a changed, symlinked, non-regular or untrusted layout
 * is rejected rather than handed to the probe or launcher. Explicit pins and fixed system paths
 * deliberately retain their documented trust model, while still requiring a regular file to exist.
 */
export function motionBrowserExecutableVerificationProblem(location: MotionBrowserExecutableLocation): string | null {
  if (location.problem) return location.problem;
  if (!isUsableExecutable(location.executable)) return "the selected browser executable is no longer a regular file";
  if (!location.autoDiscoveredCache) return null;
  if (!scanPlaywrightBrowserCache().candidates.includes(location.executable)) {
    return "the auto-discovered Playwright cache executable no longer passes canonical-path, ownership, mode, and regular-file checks";
  }
  return null;
}

/**
 * The two shipped call sites that stripped trailing separators with `/[...]+$/`.
 *
 * Both regexes are polynomial on an interior run of the separator followed by another character
 * (CodeQL js/polynomial-redos): 80_000 slashes cost over a second and the cost quadruples per doubling.
 * The update-feed base URL and the workbench's displayed location are caller-supplied strings, so the
 * cost was reachable. Each site now scans once from the end; these tests pin that the observable
 * result did not change and that a hostile run no longer costs anything noticeable.
 *
 * The workbench script ships as a browser ES module, so it is imported through a computed file URL to
 * exercise the exact code the browser runs.
 */
import { beforeAll, describe, expect, it } from "vitest";
import type { NetworkAddressResolver } from "@shellx-motion/core";
import { runWorkbenchUpdateCheck, type UpdateFetch } from "./workbench-update";

const RUN = 200_000;
// An interior run followed by one more character is what the regex could not finish; an input
// that is only trailing separators never was the expensive shape.
const HOSTILE_SEGMENT = `${"/".repeat(RUN)}x`;

function elapsedMs(run: () => void): number {
  const started = process.hrtime.bigint();
  run();
  return Number(process.hrtime.bigint() - started) / 1e6;
}

describe("update feed base URL", () => {
  const PUBLIC_RESOLVER: NetworkAddressResolver = async () => [{ address: "93.184.216.34", family: 4 }];

  async function requestedUrl(apiBaseUrl: string): Promise<string> {
    const seen: string[] = [];
    const fetchImpl: UpdateFetch = async (url) => {
      seen.push(url);
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { get: (name) => (name.toLowerCase() === "content-type" ? "application/json" : null) },
        text: async () => JSON.stringify({ tag_name: "v9.9.9", name: "ShellX Motion 9.9.9", body: "Notes." }),
        discard: () => {}
      };
    };
    await runWorkbenchUpdateCheck({
      repo: "shellx/motion", apiBaseUrl, installRoot: null, currentVersion: "1.0.0", resolver: PUBLIC_RESOLVER, fetchImpl
    });
    expect(seen).toHaveLength(1);
    return seen[0]!;
  }

  it("still drops trailing slashes from the configured base before appending the releases path", async () => {
    expect(await requestedUrl("https://api.github.com")).toBe("https://api.github.com/repos/shellx/motion/releases/latest");
    expect(await requestedUrl("https://api.github.com/")).toBe("https://api.github.com/repos/shellx/motion/releases/latest");
    expect(await requestedUrl("https://api.github.com////")).toBe("https://api.github.com/repos/shellx/motion/releases/latest");
  });

  it("does not spend quadratic time on a base with a long interior run of slashes", async () => {
    const base = `https://api.github.com/${HOSTILE_SEGMENT}`;
    const started = process.hrtime.bigint();
    const url = await requestedUrl(base);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    // Nothing trailing to trim here, so the base is used as given.
    expect(url).toBe(`${base}/repos/shellx/motion/releases/latest`);
    // The regex needed seconds at this size; everything else on this path is a few milliseconds.
    expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(1_500);
  });
});

describe("workbench location display", () => {
  interface PathDisplay { dataset: Record<string, string>; title: string; textContent: string }
  interface PathPickerModule {
    showWorkbenchPath: (display: PathDisplay, path: unknown, emptyLabel?: string, selectedLabel?: string) => void;
  }
  let mod: PathPickerModule;

  beforeAll(async () => {
    mod = (await import(new URL("../workbench/workbench-path-picker.js", import.meta.url).href)) as PathPickerModule;
  });

  /** What the label was before: strip trailing separators with the regex, then take the last segment. */
  function legacyLabel(path: string): string {
    const selected = path.trim();
    const parts = selected.replace(/[\\/]+$/, "").split(/[\\/]/);
    return parts.at(-1) || selected;
  }

  function labelFor(path: string): string {
    const display: PathDisplay = { dataset: {}, title: "", textContent: "" };
    mod.showWorkbenchPath(display, path);
    return display.textContent;
  }

  it("labels a location with its last segment exactly as the regex did", () => {
    for (const path of [
      "/home/me/renders",
      "/home/me/renders/",
      "/home/me/renders///",
      "C:\\Users\\me\\Videos",
      "C:\\Users\\me\\Videos\\",
      "C:\\Users\\me\\Videos\\/\\",
      "/",
      "//",
      "\\\\server\\share\\",
      "relative",
      "relative//",
      "a//b///",
      "  /padded/path/  "
    ]) {
      expect(labelFor(path), JSON.stringify(path)).toBe(legacyLabel(path));
    }
    expect(labelFor("/home/me/renders///")).toBe("renders");
    expect(labelFor("C:\\Users\\me\\Videos\\")).toBe("Videos");
    // Only separators: nothing left to name, so the full path is shown.
    expect(labelFor("///")).toBe("///");
  });

  it("keeps the exact path while showing the friendly label", () => {
    const display: PathDisplay = { dataset: {}, title: "", textContent: "" };
    mod.showWorkbenchPath(display, "/home/me/renders//");
    expect(display.dataset.path).toBe("/home/me/renders//");
    expect(display.title).toBe("/home/me/renders//");
    expect(display.dataset.empty).toBe("false");
  });

  it("labels a location with a long interior run of separators in linear time", () => {
    const path = `/home/me${HOSTILE_SEGMENT}`;
    let label = "";
    const ms = elapsedMs(() => { label = labelFor(path); });
    expect(label).toBe("x");
    expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(500);
  });
});

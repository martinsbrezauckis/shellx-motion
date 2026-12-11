import { describe, expect, it } from "vitest";
import { firstAvailableCloneId } from "./motion-group-structural-support";
import { uniqueDuplicateLayerId, uniqueSplitLayerId } from "./timeline-layer-ids";
import { trimEdgeRuns, trimTrailingRuns } from "./trim-edge-runs";
import type { MotionDocument } from "./types";

/** The exact idioms `trimEdgeRuns` replaced; kept here only as the equivalence oracle. */
const legacyTrimUnderscore = (value: string): string => value.replace(/^_+|_+$/g, "");
const legacyTrimHyphen = (value: string): string => value.replace(/^-+|-+$/g, "");

function elapsedMs(run: () => void): number {
  const started = process.hrtime.bigint();
  run();
  return Number(process.hrtime.bigint() - started) / 1e6;
}

describe("trimEdgeRuns", () => {
  const table: readonly string[] = [
    "",
    "_",
    "__",
    "____________",
    "a",
    "_a",
    "a_",
    "_a_",
    "___a___",
    "a_b",
    "a__b",
    "_a__b_",
    "__a_b__c__",
    "x_y_z",
    "-",
    "--",
    "-a",
    "a-",
    "--a-b--",
    "_-_a_-_",
    "-_-",
    "é",
    "_é_",
    "__é__è__",
    "日本語",
    "_日本語_",
    "\u{1F600}",
    "_\u{1F600}_",
    "__\u{1F600}__\u{1F600}__",
    "a\nb",
    "_\n_",
    "\n_a_\n",
    " _a_ "
  ];

  it("matches the legacy underscore regex on a table of edge cases", () => {
    for (const input of table) {
      expect(trimEdgeRuns(input, "_"), JSON.stringify(input)).toBe(legacyTrimUnderscore(input));
    }
  });

  it("matches the legacy hyphen regex on a table of edge cases", () => {
    for (const input of table) {
      expect(trimEdgeRuns(input, "-"), JSON.stringify(input)).toBe(legacyTrimHyphen(input));
    }
  });

  it("matches both legacy regexes on every string up to length 5 over a mixed alphabet", () => {
    // Includes an astral character (two UTF-16 code units) so a surrogate pair is exercised.
    const alphabet = ["_", "-", "a", "é", "\u{1F600}"];
    let checked = 0;
    let level: string[] = [""];
    for (let length = 0; length <= 5; length += 1) {
      for (const input of level) {
        expect(trimEdgeRuns(input, "_"), JSON.stringify(input)).toBe(legacyTrimUnderscore(input));
        expect(trimEdgeRuns(input, "-"), JSON.stringify(input)).toBe(legacyTrimHyphen(input));
        checked += 1;
      }
      level = level.flatMap((prefix) => alphabet.map((symbol) => prefix + symbol));
    }
    expect(checked).toBe(1 + 5 + 25 + 125 + 625 + 3125);
  });

  it("states the documented semantics directly", () => {
    expect(trimEdgeRuns("", "_")).toBe("");
    expect(trimEdgeRuns("____", "_")).toBe("");
    expect(trimEdgeRuns("__a__b__", "_")).toBe("a__b");
    expect(trimEdgeRuns("--a--", "_")).toBe("--a--");
    expect(trimEdgeRuns("_a_", "-")).toBe("_a_");
    expect(trimEdgeRuns("..a..", ".")).toBe("a");
    // Only the requested character is trimmed, not other separators next to it.
    expect(trimEdgeRuns("_-_a_-_", "_")).toBe("-_a_-");
  });

  it("returns the same string when nothing is trimmed", () => {
    const input = "already_clean";
    expect(trimEdgeRuns(input, "_")).toBe(input);
  });

  it("refuses a trim character that is not exactly one UTF-16 code unit", () => {
    expect(() => trimEdgeRuns("a", "")).toThrow(RangeError);
    expect(() => trimEdgeRuns("a", "__")).toThrow(RangeError);
    // An astral character is two code units: a non-`u` regex would never have matched it whole.
    expect(() => trimEdgeRuns("a", "\u{1F600}")).toThrow(RangeError);
  });

  describe("adversarial long runs (the case that made the regex polynomial)", () => {
    const run = 200_000;

    it("keeps a long interior run between two other characters in linear time", () => {
      // This is the input shape on which `/^_+|_+$/g` goes quadratic: 80_000 already costs it over a second.
      const input = `x${"_".repeat(run)}x`;
      let result = "";
      const ms = elapsedMs(() => { result = trimEdgeRuns(input, "_"); });
      expect(result).toBe(input);
      expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
    });

    it("keeps a long interior hyphen run after trimming edge hyphens in linear time", () => {
      const input = `--x${"-".repeat(run)}x--`;
      let result = "";
      const ms = elapsedMs(() => { result = trimEdgeRuns(input, "-"); });
      expect(result).toBe(`x${"-".repeat(run)}x`);
      expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
    });

    it("trims a long leading run followed by another character in linear time", () => {
      const input = `${"_".repeat(run)}x`;
      let result = "";
      const ms = elapsedMs(() => { result = trimEdgeRuns(input, "_"); });
      expect(result).toBe("x");
      expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
    });

    it("trims a long trailing run in linear time", () => {
      const input = `x${"-".repeat(run)}`;
      let result = "";
      const ms = elapsedMs(() => { result = trimEdgeRuns(input, "-"); });
      expect(result).toBe("x");
      expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
    });

    it("trims long runs on both edges around an interior run in linear time", () => {
      const input = `${"_".repeat(run)}a${"_".repeat(run)}b${"_".repeat(run)}`;
      let result = "";
      const ms = elapsedMs(() => { result = trimEdgeRuns(input, "_"); });
      expect(result).toBe(`a${"_".repeat(run)}b`);
      expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
    });

    it("trims a string made only of the trim character in linear time", () => {
      const input = "_".repeat(run);
      let result = "unset";
      const ms = elapsedMs(() => { result = trimEdgeRuns(input, "_"); });
      expect(result).toBe("");
      expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
    });

    it("agrees with the legacy regex on a run small enough for the regex to finish", () => {
      const input = `${"_".repeat(2_000)}x${"_".repeat(2_000)}y${"_".repeat(2_000)}`;
      expect(trimEdgeRuns(input, "_")).toBe(legacyTrimUnderscore(input));
    });
  });
});

describe("id generators that used the quadratic regex", () => {
  // Ids are caller-controlled; an interior run is the shape that was polynomial in the old regex.
  const run = 200_000;
  const hostile = `x${"_".repeat(run)}x`;

  it("keeps clone id generation linear and unchanged for normal ids", () => {
    // Only edge runs of "_" go; interior runs and "-" stay, exactly as the regex behaved.
    expect(firstAvailableCloneId(new Set(), "__hero__")).toBe("hero___copy");
    expect(firstAvailableCloneId(new Set(["--hero--_copy"]), "--hero--")).toBe("--hero--_copy_2");
    expect(firstAvailableCloneId(new Set(), "___")).toBe("copy");
    expect(firstAvailableCloneId(new Set(), "")).toBe("copy");
    let id = "";
    const ms = elapsedMs(() => { id = firstAvailableCloneId(new Set(), hostile); });
    expect(id).toBe(`${hostile}_copy`);
    expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
  });

  it("keeps layer split and duplicate id generation linear and unchanged for normal ids", () => {
    const motion = { layers: [] } as unknown as MotionDocument;
    expect(uniqueSplitLayerId(motion, "__hero__", 1234.4)).toBe("hero___split_1234");
    expect(uniqueDuplicateLayerId(motion, "--hero--")).toBe("--hero--_copy");
    expect(uniqueDuplicateLayerId(motion, "")).toBe("copy");
    let split = "";
    let duplicate = "";
    const ms = elapsedMs(() => {
      split = uniqueSplitLayerId(motion, hostile, 10);
      duplicate = uniqueDuplicateLayerId(motion, hostile);
    });
    expect(split).toBe(`${hostile}_split_10`);
    expect(duplicate).toBe(`${hostile}_copy`);
    expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
  });
});

/** The one-sided idioms `trimTrailingRuns` replaced; kept here only as the equivalence oracle. */
const legacyTrimSlash = (value: string): string => value.replace(/\/+$/, "");
const legacyTrimSeparators = (value: string): string => value.replace(/[\\/]+$/, "");
const legacyTrimDot = (value: string): string => value.replace(/\.+$/, "");
const legacyTrimZero = (value: string): string => value.replace(/0+$/, "");

describe("trimTrailingRuns", () => {
  const oracles: ReadonlyArray<readonly [string, (value: string) => string]> = [
    ["/", legacyTrimSlash],
    ["\\/", legacyTrimSeparators],
    ["/\\", legacyTrimSeparators],
    [".", legacyTrimDot],
    ["0", legacyTrimZero]
  ];

  const table: readonly string[] = [
    "",
    "/",
    "//",
    "\\",
    "/\\/\\",
    "a",
    "a/",
    "a//",
    "/a",
    "//a//b//",
    "a/b/c///",
    "C:\\Users\\me\\",
    "C:\\Users\\me/\\/",
    "https://api.github.com///",
    "https://api.github.com",
    "x.",
    "x...",
    "...x...",
    "1.500",
    "1.000",
    "100",
    "0",
    "000",
    "/0./0.",
    "é/",
    "日本語//",
    "\u{1F600}/",
    "a\n/",
    "/\n"
  ];

  it("matches each legacy trailing-run regex on a table of edge cases", () => {
    for (const [chars, legacy] of oracles) {
      for (const input of table) {
        expect(trimTrailingRuns(input, chars), `${JSON.stringify(chars)} ${JSON.stringify(input)}`).toBe(legacy(input));
      }
    }
  });

  it("matches every legacy regex on every string up to length 5 over a mixed alphabet", () => {
    // Includes an astral character (two UTF-16 code units) so a surrogate pair is exercised.
    const alphabet = ["/", "\\", ".", "0", "a", "é", "\u{1F600}"];
    let checked = 0;
    let level: string[] = [""];
    for (let length = 0; length <= 5; length += 1) {
      for (const input of level) {
        for (const [chars, legacy] of oracles) {
          expect(trimTrailingRuns(input, chars), `${JSON.stringify(chars)} ${JSON.stringify(input)}`).toBe(legacy(input));
        }
        checked += 1;
      }
      level = level.flatMap((prefix) => alphabet.map((symbol) => prefix + symbol));
    }
    expect(checked).toBe(1 + 7 + 49 + 343 + 2401 + 16807);
  });

  it("states the documented semantics directly", () => {
    expect(trimTrailingRuns("", "/")).toBe("");
    expect(trimTrailingRuns("////", "/")).toBe("");
    expect(trimTrailingRuns("//a//b//", "/")).toBe("//a//b");
    expect(trimTrailingRuns("a/\\/", "\\/")).toBe("a");
    // Only the requested characters are trimmed, never a neighbour, and only at the end.
    expect(trimTrailingRuns("a/ ", "/")).toBe("a/ ");
    expect(trimTrailingRuns("/a", "/")).toBe("/a");
    // The set is unordered and tolerates repeats.
    expect(trimTrailingRuns("a/\\", "//\\")).toBe("a");
  });

  it("returns the same string when nothing is trimmed", () => {
    const input = "already/clean";
    expect(trimTrailingRuns(input, "/")).toBe(input);
  });

  it("refuses an empty character set", () => {
    expect(() => trimTrailingRuns("a/", "")).toThrow(RangeError);
  });

  describe("adversarial long runs (the case that made the regex polynomial)", () => {
    const run = 200_000;

    it("keeps a long interior run followed by another character in linear time", () => {
      // The input shape on which `/\/+$/` goes quadratic: the engine rescans the run from every start index.
      for (const [chars, input] of [
        ["/", `${"/".repeat(run)}x`],
        ["/", `x${"/".repeat(run)}x`],
        ["\\/", `${"/\\".repeat(run / 2)}x`],
        [".", `x${".".repeat(run)}x`],
        ["0", `1${"0".repeat(run)}1`]
      ] as const) {
        let result = "";
        const ms = elapsedMs(() => { result = trimTrailingRuns(input, chars); });
        expect(result).toBe(input);
        expect(ms, `${JSON.stringify(chars)} completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
      }
    });

    it("trims a long trailing run in linear time", () => {
      for (const [chars, tail, head] of [["/", "/", "x"], ["\\/", "/\\", "a/b"], [".", ".", "1.5"]] as const) {
        const input = `${head}${tail.repeat(run / tail.length)}`;
        let result = "unset";
        const ms = elapsedMs(() => { result = trimTrailingRuns(input, chars); });
        expect(result).toBe(head);
        expect(ms, `${JSON.stringify(chars)} completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
      }
    });

    it("trims a string made only of the trim characters in linear time", () => {
      const input = "/\\".repeat(run / 2);
      let result = "unset";
      const ms = elapsedMs(() => { result = trimTrailingRuns(input, "\\/"); });
      expect(result).toBe("");
      expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
    });

    it("trims only the end when a long run also starts the string and is followed by text", () => {
      const input = `${"/".repeat(run)}a${"/".repeat(run)}b${"/".repeat(run)}`;
      let result = "";
      const ms = elapsedMs(() => { result = trimTrailingRuns(input, "/"); });
      expect(result).toBe(`${"/".repeat(run)}a${"/".repeat(run)}b`);
      expect(ms, `completed in ${ms.toFixed(1)} ms`).toBeLessThan(100);
    });

    it("agrees with the legacy regex on a run small enough for the regex to finish", () => {
      const input = `${"/".repeat(2_000)}x${"/\\".repeat(1_000)}y${"/".repeat(2_000)}`;
      expect(trimTrailingRuns(input, "/")).toBe(legacyTrimSlash(input));
      expect(trimTrailingRuns(input, "\\/")).toBe(legacyTrimSeparators(input));
    });
  });
});

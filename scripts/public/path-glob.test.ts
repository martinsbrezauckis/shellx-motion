import { describe, expect, it } from "vitest";
import { globToRegExp } from "./path-glob.mjs";

describe("globToRegExp", () => {
  it("matches a literal path exactly and nothing around it", () => {
    const pattern = globToRegExp("packages/a/src/x.ts");
    expect(pattern.test("packages/a/src/x.ts")).toBe(true);
    expect(pattern.test("packages/a/src/x.tsx")).toBe(false);
    expect(pattern.test("packages/a/src/xxts")).toBe(false);
    expect(pattern.test("other/packages/a/src/x.ts")).toBe(false);
    expect(pattern.test("packages/a/src/x.ts/extra")).toBe(false);
  });

  it("lets a leading **/ stand for zero or more whole segments", () => {
    const pattern = globToRegExp("**/packages/a/src/x.ts");
    expect(pattern.test("packages/a/src/x.ts")).toBe(true);
    expect(pattern.test("nested/dir/packages/a/src/x.ts")).toBe(true);
    // A segment boundary is required: it must not match a path that merely ends the same way.
    expect(pattern.test("notpackages/a/src/x.ts")).toBe(false);
  });

  it("keeps a single * inside one segment and lets a trailing ** take the rest", () => {
    expect(globToRegExp("**/*.tsbuildinfo").test("packages/a/tsconfig.tsbuildinfo")).toBe(true);
    expect(globToRegExp("a/*/c").test("a/b/c")).toBe(true);
    expect(globToRegExp("a/*/c").test("a/b/b/c")).toBe(false);
    expect(globToRegExp("a/**").test("a/b/c/d.ts")).toBe(true);
  });

  it("treats regular-expression syntax in a glob as literal text", () => {
    const pattern = globToRegExp("a/b.c+(d)/[e].ts");
    expect(pattern.test("a/b.c+(d)/[e].ts")).toBe(true);
    expect(pattern.test("a/bXc+(d)/[e].ts")).toBe(false);
    expect(pattern.test("a/b.cc(d)/e.ts")).toBe(false);
  });
});

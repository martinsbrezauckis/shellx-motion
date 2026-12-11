import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  asciiJson,
  queryWindowsOutputAclJson,
  runWindowsOutputAclOneShot,
  WINDOWS_OUTPUT_ACL_HELPER_SCRIPT,
  WINDOWS_OUTPUT_ACL_ONE_SHOT_SCRIPT,
  WINDOWS_OUTPUT_ACL_QUERY_PER_PATH,
  type WindowsPrivateAclTarget,
  type WindowsOutputAclQueryRoutes
} from "./windows-output-acl-query";
import { parseWindowsOutputAclSnapshots } from "./windows-output-acl";
import { composePowerShellHelperScript, isStaticPowerShellScript, spawnStaticPowerShellChild } from "./windows-powershell-child";
import { PowerShellHelperRequestError, PowerShellHelperStartError, PowerShellLineHelper } from "./windows-powershell-helper";
import { spawnFakeHelperChild } from "./windows-powershell-helper.test-support";

/** sha256 of the one-shot script exactly as it shipped in 0.2.69 (before the helper existed). */
const SHIPPED_ONE_SHOT_SHA256 = "bde45ab73ca4dfafa6d627d43888e148a8e4dada6935ec39752c63fc95472ec0";

describe("Windows output ACL query scripts", () => {
  it("keeps the one-shot fallback byte-identical to the script that shipped", () => {
    expect(createHash("sha256").update(WINDOWS_OUTPUT_ACL_ONE_SHOT_SCRIPT).digest("hex")).toBe(SHIPPED_ONE_SHOT_SHA256);
  });

  it("runs the same per-directory query text in the helper as in the one-shot", () => {
    expect(WINDOWS_OUTPUT_ACL_ONE_SHOT_SCRIPT).toContain(`foreach($path in @($paths)){${WINDOWS_OUTPUT_ACL_QUERY_PER_PATH}}`);
    expect(WINDOWS_OUTPUT_ACL_HELPER_SCRIPT).toContain(`if($path -is [string]){${WINDOWS_OUTPUT_ACL_QUERY_PER_PATH}}`);
  });

  it("is static: one line, no double quote, no caller text, paths only through stdin", () => {
    for (const script of [WINDOWS_OUTPUT_ACL_HELPER_SCRIPT]) {
      expect(isStaticPowerShellScript(script)).toBe(true);
      expect(script).not.toMatch(/["\r\n\0]/);
      expect(script).not.toMatch(/Invoke-Expression|\biex\b|Add-Type|-EncodedCommand/i);
      expect(script).not.toContain("SHELLX_MOTION_OUTPUT_ACL_PATHS");
    }
    expect(WINDOWS_OUTPUT_ACL_HELPER_SCRIPT).toContain("ConvertFrom-Json -InputObject $payload");
    expect(WINDOWS_OUTPUT_ACL_HELPER_SCRIPT).toContain("Get-Item -LiteralPath $path");
  });

  it("refuses a script that could not travel as one unquoted-safe argument", () => {
    expect(isStaticPowerShellScript("Write-Output 'ok'")).toBe(true);
    for (const script of ["Write-Output \"ok\"", "a\nb", "a\rb", "", "caf\u00e9"]) {
      expect(isStaticPowerShellScript(script)).toBe(false);
    }
    expect(() => spawnStaticPowerShellChild("Write-Output \"ok\"")).toThrow(/static one-line script/);
  });

  it("composes the request loop with a handshake, sanitised errors and an end-of-input exit", () => {
    const script = composePowerShellHelperScript({ protocolVersion: "x9", setup: ["$a=1"], handler: ["$json='{}'"] });
    expect(script).toContain("'READY'+$tab+'x9'");
    expect(script).toContain("$null -eq $line){break}");
    expect(script).toContain("-replace '[^\\x20-\\x7e]','?'");
    expect(isStaticPowerShellScript(script)).toBe(true);
  });
});

describe("asciiJson", () => {
  it("carries any text as printable ASCII that parses back to the same value", () => {
    const paths = [
      "C:\\Users\\Ūsēr Ņāmē\\out put",
      "C:\\a\"b\\c\td\ne\rf",
      "D:\\\ud83d\ude00\u2028\u007f\u0000",
      "\\\\?\\C:\\\ud800 lone surrogate"
    ];
    const encoded = asciiJson(paths);
    expect(encoded).toMatch(/^[\x20-\x7e]*$/);
    expect(JSON.parse(encoded)).toEqual(paths);
  });
});

describe("asciiJson over a real pipe", () => {
  it("delivers non-ASCII paths to a child unchanged through the line protocol", async () => {
    const helper = new PowerShellLineHelper({
      name: "pipe", protocolVersion: "t1", requestTimeoutMs: 5_000, maxResponseBytes: 8_192,
      spawnChild: () => spawnFakeHelperChild()
    });
    try {
      const paths = ["C:\\Users\\\u016As\u0113r \u0145\u0101m\u0113\\out", "D:\\\ud83d\ude00\\\u2028", "E:\\tab\there"];
      // The fake child echoes the payload; the real script would ConvertFrom-Json the same text.
      expect(JSON.parse(await helper.request(`echo:${asciiJson(paths)}`))).toEqual(paths);
    } finally {
      helper.dispose();
    }
  });
});

describe("queryWindowsOutputAclJson routing", () => {
  function routes(overrides: Partial<WindowsOutputAclQueryRoutes>) {
    const calls = { helper: [] as string[], oneShot: [] as Array<Parameters<WindowsOutputAclQueryRoutes["oneShot"]>[0]> };
    const value: WindowsOutputAclQueryRoutes = {
      helper: async (payload) => { calls.helper.push(payload); return "[]"; },
      oneShot: async (paths) => { calls.oneShot.push(paths); return "[ONE-SHOT]"; },
      ...overrides
    };
    return { value, calls };
  }

  it("uses the helper and never the one-shot when the helper answers", async () => {
    const { value, calls } = routes({});
    expect(await queryWindowsOutputAclJson(["C:\\a", "C:\\b"], value)).toBe("[]");
    expect(calls.helper).toEqual([JSON.stringify(["C:\\a", "C:\\b"])]);
    expect(calls.oneShot).toHaveLength(0);
  });

  it("falls back to the one-shot only when the helper cannot start", async () => {
    const { value, calls } = routes({ helper: async () => { throw new PowerShellHelperStartError("no start"); } });
    expect(await queryWindowsOutputAclJson(["C:\\a"], value)).toBe("[ONE-SHOT]");
    expect(calls.oneShot).toEqual([["C:\\a"]]);
  });

  it("refuses, without trying the one-shot, when the helper fails after a request was sent", async () => {
    const { value, calls } = routes({ helper: async () => { throw new PowerShellHelperRequestError("died"); } });
    await expect(queryWindowsOutputAclJson(["C:\\a"], value)).rejects.toThrow("died");
    expect(calls.oneShot).toHaveLength(0);
  });

  it("refuses an oversized route before running any query", async () => {
    const { value, calls } = routes({});
    await expect(queryWindowsOutputAclJson(Array.from({ length: 1_025 }, (_, i) => `C:\\d${i}`), value)).rejects.toThrow(/too many paths/);
    expect(calls.helper).toHaveLength(0);
  });
});

describe("Windows output ACL helper on a real child", () => {
  const roots: string[] = [];
  const helpers: PowerShellLineHelper[] = [];
  afterEach(async () => {
    for (const helper of helpers.splice(0)) helper.dispose();
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  function aclHelper() {
    const helper = new PowerShellLineHelper({
      name: "test ACL",
      protocolVersion: "acl1",
      requestTimeoutMs: 30_000,
      startupTimeoutMs: 30_000,
      maxResponseBytes: 1024 * 1024,
      spawnChild: () => spawnStaticPowerShellChild(WINDOWS_OUTPUT_ACL_HELPER_SCRIPT)
    });
    helpers.push(helper);
    return helper;
  }

  it.skipIf(process.platform !== "win32")("answers many queries from one PowerShell process with the one-shot's snapshots", async () => {
    const root = await mkdtemp(join(tmpdir(), "shellx-motion-acl-helper-\u0101\u00e9-"));
    roots.push(root);
    const helper = aclHelper();
    const paths = [root, tmpdir()];
    const viaHelper = [];
    for (let index = 0; index < 8; index += 1) {
      viaHelper.push(parseWindowsOutputAclSnapshots(await helper.request(asciiJson(paths)), 2));
    }
    expect(helper.childrenStarted).toBe(1);
    const oneShot = parseWindowsOutputAclSnapshots(await runWindowsOutputAclOneShot(paths), 2);
    for (const snapshots of viaHelper) expect(snapshots).toEqual(oneShot);
  }, 90_000);

  it.skipIf(process.platform !== "win32")("answers a non-directory and a missing path with a query failure and stays usable", async () => {
    const root = await mkdtemp(join(tmpdir(), "shellx-motion-acl-helper-"));
    roots.push(root);
    const file = join(root, "plain.txt");
    await writeFile(file, "x");
    const helper = aclHelper();
    await expect(helper.request(asciiJson([file]))).rejects.toThrow(/not a directory/);
    await expect(helper.request(asciiJson([join(root, "missing")]))).rejects.toThrow(/query failed/);
    expect(parseWindowsOutputAclSnapshots(await helper.request(asciiJson([root])), 1)).toHaveLength(1);
    expect(helper.childrenStarted).toBe(1);

    const targets: WindowsPrivateAclTarget[] = [{ path: root, kind: "directory" }, { path: file, kind: "file" }];
    const warm = parseWindowsOutputAclSnapshots(await helper.request(asciiJson(targets)), targets.length);
    const oneShot = parseWindowsOutputAclSnapshots(await runWindowsOutputAclOneShot(targets), targets.length);
    expect(warm).toEqual(oneShot);
    expect(helper.childrenStarted).toBe(1);
    await expect(helper.request(asciiJson([{ path: root, kind: "file" }]))).rejects.toThrow(/wrong type/);
  }, 90_000);
});

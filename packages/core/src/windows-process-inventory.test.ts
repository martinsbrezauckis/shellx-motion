import { afterEach, describe, expect, it } from "vitest";
import { sumBoundedProcessTreeRss } from "./job-governor";
import {
  createWindowsProcessInventoryReader,
  parseWindowsProcessInventory,
  WINDOWS_PROCESS_INVENTORY_HELPER_SCRIPT,
  WINDOWS_PROCESS_INVENTORY_ONE_SHOT_SCRIPT,
  windowsProcessInventoryRows
} from "./windows-process-inventory";
import { isStaticPowerShellScript, spawnStaticPowerShellChild } from "./windows-powershell-child";
import { PowerShellHelperRequestError, PowerShellHelperStartError, PowerShellLineHelper } from "./windows-powershell-helper";

describe("Windows process inventory", () => {
  it("keeps the original one-shot query and shares its row query with the helper", () => {
    expect(WINDOWS_PROCESS_INVENTORY_ONE_SHOT_SCRIPT).toBe([
      "$ErrorActionPreference='Stop'",
      "$rows=Get-CimInstance Win32_Process | Select-Object @{n='pid';e={[int64]$_.ProcessId}},@{n='parentPid';e={[int64]$_.ParentProcessId}},@{n='rssBytes';e={[int64]$_.WorkingSetSize}}",
      "@($rows) | ConvertTo-Json -Compress"
    ].join("; "));
    expect(WINDOWS_PROCESS_INVENTORY_HELPER_SCRIPT).toContain("$rows=Get-CimInstance Win32_Process | Select-Object @{n='pid';e={[int64]$_.ProcessId}},@{n='parentPid';e={[int64]$_.ParentProcessId}},@{n='rssBytes';e={[int64]$_.WorkingSetSize}}");
    expect(isStaticPowerShellScript(WINDOWS_PROCESS_INVENTORY_HELPER_SCRIPT)).toBe(true);
    expect(WINDOWS_PROCESS_INVENTORY_HELPER_SCRIPT).not.toMatch(/["\r\n]/);
  });

  it("parses a single object and an array alike, with or without a byte-order mark", () => {
    expect(parseWindowsProcessInventory('\uFEFF{"pid":4,"parentPid":0,"rssBytes":10}')).toEqual([{ pid: 4, parentPid: 0, rssBytes: 10 }]);
    expect(parseWindowsProcessInventory('[{"pid":4,"parentPid":0,"rssBytes":10},{"pid":5,"parentPid":4,"rssBytes":20}]')).toHaveLength(2);
    const rows = parseWindowsProcessInventory('[{"pid":4,"parentPid":0,"rssBytes":10},{"pid":5,"parentPid":4,"rssBytes":20}]');
    expect(sumBoundedProcessTreeRss(rows, 4)).toBe(30);
  });

  it("fails an inventory that lists no process instead of reading it as a zero-byte tree", async () => {
    // PowerShell 5.1 prints `[]` for an empty list in the helper's form and nothing in the original
    // one-shot's form; the original failed the sample (`JSON.parse("")`), so both forms must fail.
    for (const empty of ["[]", " [] ", "\uFEFF[]", ""]) {
      expect(() => parseWindowsProcessInventory(empty)).toThrow();
    }
    const calls: string[] = [];
    const read = createWindowsProcessInventoryReader({
      helper: async () => { calls.push("helper"); return "[]"; },
      oneShot: async () => { calls.push("one-shot"); return '{"pid":1,"parentPid":0,"rssBytes":1}'; }
    });
    await expect(read()).rejects.toThrow(/no processes/);
    // A helper that answered is not second-guessed through the one-shot.
    expect(calls).toEqual(["helper"]);
  });

  it("still reads a watched process that is absent from a non-empty inventory as zero bytes, as before", () => {
    // A watched helper process can exit between two polls; the governor has always counted that as
    // 0 bytes on every platform, so only a wholly empty inventory is a failure.
    const rows = parseWindowsProcessInventory('[{"pid":4,"parentPid":0,"rssBytes":10}]');
    expect(sumBoundedProcessTreeRss(rows, 4_242)).toBe(0);
  });

  it("lets concurrent readers share one read and starts a new read afterwards", async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = createWindowsProcessInventoryReader({
      helper: async () => { reads += 1; await gate; return '[{"pid":1,"parentPid":0,"rssBytes":1}]'; },
      oneShot: async () => { throw new Error("must not run"); }
    });
    const pending = [read(), read(), read()];
    release();
    await Promise.all(pending);
    expect(reads).toBe(1);
    await read();
    expect(reads).toBe(2);
  });

  it("falls back to the one-shot only for a helper that cannot start", async () => {
    const calls: string[] = [];
    const fallback = createWindowsProcessInventoryReader({
      helper: async () => { calls.push("helper"); throw new PowerShellHelperStartError("no start"); },
      oneShot: async () => { calls.push("one-shot"); return '{"pid":1,"parentPid":0,"rssBytes":1}'; }
    });
    expect(await fallback()).toEqual([{ pid: 1, parentPid: 0, rssBytes: 1 }]);
    expect(calls).toEqual(["helper", "one-shot"]);
    const failing = createWindowsProcessInventoryReader({
      helper: async () => { throw new PowerShellHelperRequestError("died"); },
      oneShot: async () => { throw new Error("must not run"); }
    });
    await expect(failing()).rejects.toThrow("died");
  });
});

describe("Windows process inventory helper on a real child", () => {
  const helpers: PowerShellLineHelper[] = [];
  afterEach(() => {
    for (const helper of helpers.splice(0)) helper.dispose();
  });

  it.skipIf(process.platform !== "win32")("reports this process and its parent from one warm PowerShell", async () => {
    const helper = new PowerShellLineHelper({
      name: "test inventory",
      protocolVersion: "inv1",
      requestTimeoutMs: 30_000,
      startupTimeoutMs: 30_000,
      maxResponseBytes: 4 * 1024 * 1024,
      spawnChild: () => spawnStaticPowerShellChild(WINDOWS_PROCESS_INVENTORY_HELPER_SCRIPT)
    });
    helpers.push(helper);
    for (let index = 0; index < 3; index += 1) {
      const rows = parseWindowsProcessInventory(await helper.request("")) as Array<{ pid: number; parentPid: number; rssBytes: number }>;
      const own = rows.find((row) => row.pid === process.pid);
      expect(own?.rssBytes).toBeGreaterThan(0);
      expect(sumBoundedProcessTreeRss(rows, process.pid)).toBeGreaterThanOrEqual(own!.rssBytes);
    }
    expect(helper.childrenStarted).toBe(1);
    expect((await windowsProcessInventoryRows()).length).toBeGreaterThan(1);
  }, 90_000);
});

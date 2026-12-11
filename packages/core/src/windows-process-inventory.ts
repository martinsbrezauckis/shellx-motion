/**
 * The Windows process inventory the job governor sums into a process-tree RSS figure.
 *
 * Windows exposes no cheap per-tree working-set call to Node, so the governor reads every
 * process's id, parent id and working set from WMI (`Win32_Process`) about once a second per job.
 * Starting a PowerShell process for each read was most of the governor's cost on Windows. The read
 * runs in the shared warm helper (windows-powershell-helper.ts) and falls back to the original
 * one-shot spawn when the helper cannot start.
 *
 * The figure is best-effort telemetry that the governor already tolerates failing, so unlike the
 * DACL query this module may join a read that is already in flight instead of queueing a second
 * one: every caller sums the same inventory, which is at most one query duration old.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { composePowerShellHelperScript, spawnStaticPowerShellChild, WINDOWS_POWERSHELL_STATIC_FLAGS } from "./windows-powershell-child";
import { PowerShellHelperStartError, PowerShellLineHelper } from "./windows-powershell-helper";
import { resolveWindowsSystemExecutable } from "./windows-system-executable";

const execFileAsync = promisify(execFile);
const MIB = 1024 * 1024;
const INVENTORY_TIMEOUT_MS = 10_000;
const INVENTORY_MAX_BYTES = 4 * MIB;

const INVENTORY_ROWS = "$rows=Get-CimInstance Win32_Process | Select-Object @{n='pid';e={[int64]$_.ProcessId}},@{n='parentPid';e={[int64]$_.ParentProcessId}},@{n='rssBytes';e={[int64]$_.WorkingSetSize}}";

/** The original one-shot script. */
export const WINDOWS_PROCESS_INVENTORY_ONE_SHOT_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  INVENTORY_ROWS,
  "@($rows) | ConvertTo-Json -Compress"
].join("; ");

/** The helper script: the same query, answered per request (the request payload is unused). */
export const WINDOWS_PROCESS_INVENTORY_HELPER_SCRIPT = composePowerShellHelperScript({
  protocolVersion: "inv1",
  setup: [],
  handler: [INVENTORY_ROWS, "$json=ConvertTo-Json -InputObject @($rows) -Compress"]
});

export interface WindowsProcessInventoryRoutes {
  helper: () => Promise<string>;
  oneShot: () => Promise<string>;
}

/**
 * Parse the inventory JSON (one object, or an array) into rows for `sumBoundedProcessTreeRss`.
 * A host always lists at least itself, so an empty list is a failed inspection, never "0 bytes":
 * the original one-shot printed nothing for it and `JSON.parse("")` failed the sample, while the
 * helper form prints `[]`, which would otherwise pass as an empty (zero-byte) process tree.
 */
export function parseWindowsProcessInventory(raw: string): unknown[] {
  const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, "").trim());
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  if (rows.length === 0) throw new Error("Windows process inventory listed no processes.");
  return rows;
}

let sharedHelper: PowerShellLineHelper | null = null;
function inventoryHelper(): PowerShellLineHelper {
  sharedHelper ??= new PowerShellLineHelper({
    name: "Windows process inventory",
    protocolVersion: "inv1",
    requestTimeoutMs: INVENTORY_TIMEOUT_MS,
    maxResponseBytes: INVENTORY_MAX_BYTES,
    spawnChild: () => spawnStaticPowerShellChild(WINDOWS_PROCESS_INVENTORY_HELPER_SCRIPT)
  });
  return sharedHelper;
}

const DEFAULT_ROUTES: WindowsProcessInventoryRoutes = {
  helper: () => inventoryHelper().request(""),
  oneShot: async () => {
    const { stdout } = await execFileAsync(
      resolveWindowsSystemExecutable("powershell"),
      [...WINDOWS_POWERSHELL_STATIC_FLAGS, WINDOWS_PROCESS_INVENTORY_ONE_SHOT_SCRIPT],
      { encoding: "utf8", timeout: INVENTORY_TIMEOUT_MS, maxBuffer: INVENTORY_MAX_BYTES }
    );
    return stdout;
  }
};

/** A reader that lets concurrent callers share the read already in flight. */
export function createWindowsProcessInventoryReader(routes: WindowsProcessInventoryRoutes): () => Promise<unknown[]> {
  let inFlight: Promise<unknown[]> | null = null;
  return () => {
    if (inFlight) return inFlight;
    const read = readInventory(routes);
    inFlight = read;
    const clear = () => { if (inFlight === read) inFlight = null; };
    read.then(clear, clear);
    return read;
  };
}

/** Read the host process inventory once; concurrent callers share the read already in flight. */
export const windowsProcessInventoryRows = createWindowsProcessInventoryReader(DEFAULT_ROUTES);

async function readInventory(routes: WindowsProcessInventoryRoutes): Promise<unknown[]> {
  let raw: string;
  try {
    raw = await routes.helper();
  } catch (error) {
    if (!(error instanceof PowerShellHelperStartError)) throw error;
    raw = await routes.oneShot();
  }
  return parseWindowsProcessInventory(raw);
}

/**
 * How Motion asks Windows for the raw DACL of output-route directories.
 *
 * `QUERY_*` below is the static PowerShell text that reads the descriptor; windows-output-acl.ts
 * evaluates what it returns. This module only decides HOW the query runs:
 *
 * 1. Through the shared long-lived helper (windows-powershell-helper.ts), when it can start. Each
 *    request re-reads the DACL from Windows in the warm process, so the answer is as fresh as a
 *    new process would give. Paths travel as printable-ASCII JSON on stdin and are parsed as
 *    literal data by the script; the script text never contains a path.
 * 2. Through the original one-shot spawn (paths in `SHELLX_MOTION_OUTPUT_ACL_PATHS`), when the
 *    helper cannot start or hands back the "start failed" signal. It is byte-for-byte the query
 *    Motion has always run, with its own 15 s limit.
 *
 * A helper that fails AFTER it was sent a request is not retried through the one-shot: the request
 * is refused, exactly as a failed one-shot refuses, and the next request starts a clean helper.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { composePowerShellHelperScript, spawnStaticPowerShellChild, WINDOWS_POWERSHELL_STATIC_FLAGS } from "./windows-powershell-child";
import { PowerShellHelperStartError, PowerShellLineHelper } from "./windows-powershell-helper";
import { resolveWindowsSystemExecutable } from "./windows-system-executable";

const execFileAsync = promisify(execFile);
const MAX_PATHS = 1_024;
const QUERY_TIMEOUT_MS = 15_000;
const QUERY_MAX_BYTES = 1024 * 1024;

const QUERY_SECTIONS = "$sections=[Security.AccessControl.AccessControlSections]::Access -bor [Security.AccessControl.AccessControlSections]::Owner";
const QUERY_CURRENT_SID = "$currentSid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value";
/** Reads ONE directory's owner and DACL into `$results`. Shared verbatim by both execution routes. */
export const WINDOWS_OUTPUT_ACL_QUERY_PER_PATH = "$item=Get-Item -LiteralPath $path -Force;if(-not $item.PSIsContainer){throw 'Output ACL target is not a directory'};$security=$item.GetAccessControl($sections);$raw=New-Object Security.AccessControl.RawSecurityDescriptor($security.GetSecurityDescriptorBinaryForm(),0);$aces=@();if($null -ne $raw.DiscretionaryAcl){foreach($ace in $raw.DiscretionaryAcl){$qualified=$ace -as [Security.AccessControl.QualifiedAce];$aces+=[pscustomobject]@{type=$ace.AceType.ToString();sid=if($null -eq $qualified){$null}else{$qualified.SecurityIdentifier.Value};accessMask=if($null -eq $qualified){0}else{[int64]$qualified.AccessMask};aceFlags=[int]$ace.AceFlags}}};$owner=$security.GetOwner([Security.Principal.SecurityIdentifier]);$results+=[pscustomobject]@{currentSid=$currentSid;ownerSid=if($null -eq $owner){$null}else{$owner.Value};daclPresent=($null -ne $raw.DiscretionaryAcl);daclProtected=$security.AreAccessRulesProtected;aces=$aces}";
const QUERY_RESULT_JSON = "ConvertTo-Json -InputObject @($results) -Compress -Depth 4";

/** The original one-shot script: paths arrive in the environment, the result goes to stdout. */
export const WINDOWS_OUTPUT_ACL_ONE_SHOT_SCRIPT = [
  "$ErrorActionPreference='Stop'",
  QUERY_SECTIONS,
  QUERY_CURRENT_SID,
  "$paths=ConvertFrom-Json -InputObject $env:SHELLX_MOTION_OUTPUT_ACL_PATHS",
  "$results=@()",
  `foreach($path in @($paths)){${WINDOWS_OUTPUT_ACL_QUERY_PER_PATH}}`,
  QUERY_RESULT_JSON
].join("; ");

/** The helper script: the same query per request, with paths arriving as JSON on stdin. */
export const WINDOWS_OUTPUT_ACL_HELPER_SCRIPT = composePowerShellHelperScript({
  protocolVersion: "acl1",
  setup: [QUERY_SECTIONS, QUERY_CURRENT_SID],
  handler: [
    "$paths=ConvertFrom-Json -InputObject $payload",
    "$results=@()",
    `foreach($path in @($paths)){${WINDOWS_OUTPUT_ACL_QUERY_PER_PATH}}`,
    `$json=${QUERY_RESULT_JSON}`
  ]
});

export interface WindowsOutputAclQueryRoutes {
  helper: (payload: string) => Promise<string>;
  oneShot: (paths: readonly string[]) => Promise<string>;
}

/** Return the JSON array text for `paths`, in order, one descriptor per path. */
export async function queryWindowsOutputAclJson(
  paths: readonly string[],
  routes: WindowsOutputAclQueryRoutes = DEFAULT_ROUTES
): Promise<string> {
  if (paths.length > MAX_PATHS) throw new Error("Windows output DACL inspection received too many paths.");
  try {
    return await routes.helper(asciiJson(paths));
  } catch (error) {
    if (!(error instanceof PowerShellHelperStartError)) throw error;
  }
  return await routes.oneShot(paths);
}

/** JSON whose every character is printable ASCII, so the stdin transport needs no text encoding. */
export function asciiJson(value: unknown): string {
  return JSON.stringify(value).replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

let sharedHelper: PowerShellLineHelper | null = null;

function aclHelper(): PowerShellLineHelper {
  sharedHelper ??= new PowerShellLineHelper({
    name: "Windows output ACL",
    protocolVersion: "acl1",
    requestTimeoutMs: QUERY_TIMEOUT_MS,
    maxResponseBytes: QUERY_MAX_BYTES,
    spawnChild: () => spawnStaticPowerShellChild(WINDOWS_OUTPUT_ACL_HELPER_SCRIPT)
  });
  return sharedHelper;
}

/** The original one-shot spawn: one fresh PowerShell per query, paths in the environment. */
export async function runWindowsOutputAclOneShot(paths: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    resolveWindowsSystemExecutable("powershell"),
    [...WINDOWS_POWERSHELL_STATIC_FLAGS, WINDOWS_OUTPUT_ACL_ONE_SHOT_SCRIPT],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: QUERY_TIMEOUT_MS,
      maxBuffer: QUERY_MAX_BYTES,
      env: { ...process.env, SHELLX_MOTION_OUTPUT_ACL_PATHS: JSON.stringify(paths) }
    }
  );
  return stdout;
}

const DEFAULT_ROUTES: WindowsOutputAclQueryRoutes = {
  helper: (payload) => aclHelper().request(payload),
  oneShot: runWindowsOutputAclOneShot
};

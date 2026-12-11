/**
 * Spawning and scripting of the fixed Windows PowerShell queries Motion keeps alive as helpers.
 *
 * Every script handed to `spawnStaticPowerShellChild` is a module-level constant of Motion; none
 * is assembled from a request, a path, an environment value, or any other runtime input. The
 * executable is the OS-owned canonical `powershell.exe` from `resolveWindowsSystemExecutable`, never
 * a PATH or SystemRoot lookup. Request data reaches a helper only as JSON text on stdin (see
 * windows-powershell-helper.ts), where the script treats it as a literal value.
 *
 * Scripts are passed as ONE command-line argument with no embedded double quote or line break, the
 * same shape the original one-shot queries used, so no quoting layer has to be trusted: Node wraps
 * the argument in double quotes, and the script has nothing inside it that could end that quoting.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolveWindowsSystemExecutable } from "./windows-system-executable";

/** The flags every Motion PowerShell query uses: no profile, no prompt, command text follows. */
export const WINDOWS_POWERSHELL_STATIC_FLAGS = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"] as const;

const SAFE_SCRIPT = /^[\x20-\x21\x23-\x7e]+$/;

/** True for a script that fits the one-argument, nothing-to-escape shape described above. */
export function isStaticPowerShellScript(script: string): boolean {
  return SAFE_SCRIPT.test(script) && script.length <= 16_384;
}

/** Start the long-lived helper child for `script`. Throws when the script is not static-safe. */
export function spawnStaticPowerShellChild(script: string): ChildProcessWithoutNullStreams {
  if (!isStaticPowerShellScript(script)) throw new Error("Motion PowerShell helper script is not a static one-line script.");
  return spawn(resolveWindowsSystemExecutable("powershell"), [...WINDOWS_POWERSHELL_STATIC_FLAGS, script], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    env: process.env
  });
}

/**
 * Compose the request loop around a query. `setup` runs once; `handler` runs per request with the
 * request payload in `$payload` and must leave the response text in `$json`. The loop answers
 * `<id> TAB OK|ERR TAB <text>` per the protocol in windows-powershell-helper.ts, reports any
 * failure as a sanitised one-line ERR instead of dying, and leaves when stdin reaches end of file.
 */
export function composePowerShellHelperScript(input: { protocolVersion: string; setup: readonly string[]; handler: readonly string[] }): string {
  return [
    "$ErrorActionPreference='Stop'",
    "$ProgressPreference='SilentlyContinue'",
    ...input.setup,
    "$stdin=[Console]::In",
    "$stdout=[Console]::Out",
    "$tab=[string][char]9",
    `$stdout.WriteLine('0'+$tab+'READY'+$tab+'${input.protocolVersion}')`,
    "while($true){$line=$stdin.ReadLine();if($null -eq $line){break};$id='0';"
      + "try{$cut=$line.IndexOf([char]9);if($cut -lt 1){throw 'Malformed request'};"
      + "$candidate=$line.Substring(0,$cut);if($candidate -notmatch '^[0-9]{1,10}$'){throw 'Malformed request id'};"
      + "$id=$candidate;$payload=$line.Substring($cut+1);"
      + `${input.handler.join(";")};`
      + "$stdout.WriteLine($id+$tab+'OK'+$tab+$json)}"
      + "catch{$message=([string]$_.Exception.Message) -replace '[^\\x20-\\x7e]','?';"
      + "if($message.Length -gt 300){$message=$message.Substring(0,300)};"
      + "$stdout.WriteLine($id+$tab+'ERR'+$tab+$message)}}"
  ].join("; ");
}

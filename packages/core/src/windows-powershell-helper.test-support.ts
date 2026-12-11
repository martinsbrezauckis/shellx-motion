import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

/**
 * A stand-in for the PowerShell helper child that speaks the same line protocol (see
 * windows-powershell-helper.ts), so the protocol and the failure policy are testable on Linux.
 * The payload picks the behaviour: `echo:<text>`, `err:<text>`, `pid`, `slow:<ms>`, `hang`,
 * `crash`, `wrongid`, `extra`, `garbage`, `huge`, `reply-then-exit`.
 */
const FAKE_HELPER_SOURCE = String.raw`
const version = process.argv[1];
const startup = process.argv[2];
if (startup === "exit") process.exit(7);
if (startup === "silent") setInterval(() => {}, 1000);
else process.stdout.write("0\tREADY\t" + (startup === "wrong-version" ? "other" : version) + "\n");
if (startup === "noread") setInterval(() => {}, 1000); // answers READY, then never reads its stdin
else {
let buffered = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffered += chunk;
  for (;;) {
    const newline = buffered.indexOf("\n");
    if (newline < 0) break;
    const line = buffered.slice(0, newline);
    buffered = buffered.slice(newline + 1);
    const tab = line.indexOf("\t");
    const id = Number(line.slice(0, tab));
    const payload = line.slice(tab + 1);
    const reply = (status, body, replyId = id) => process.stdout.write(replyId + "\t" + status + "\t" + body + "\n");
    if (payload.startsWith("echo:")) reply("OK", payload.slice(5));
    else if (payload.startsWith("err:")) reply("ERR", payload.slice(4));
    else if (payload === "pid") reply("OK", String(process.pid));
    else if (payload.startsWith("slow:")) setTimeout(() => reply("OK", "slow"), Number(payload.slice(5)));
    else if (payload === "hang") continue;
    else if (payload === "crash") process.exit(3);
    else if (payload === "wrongid") reply("OK", "x", id + 1);
    else if (payload === "extra") { reply("OK", "first"); reply("OK", "second"); }
    else if (payload === "garbage") process.stdout.write("not a protocol line\n");
    else if (payload === "huge") process.stdout.write("x".repeat(5000));
    else if (payload === "reply-then-exit") { reply("OK", "bye"); setTimeout(() => process.exit(0), 20); }
    else reply("ERR", "unknown payload");
  }
});
process.stdin.on("end", () => process.exit(0));
}
`;

export function spawnFakeHelperChild(options: { protocolVersion?: string; startup?: "ok" | "exit" | "silent" | "wrong-version" | "noread" } = {}): ChildProcessWithoutNullStreams {
  return spawn(process.execPath, ["-e", FAKE_HELPER_SOURCE, options.protocolVersion ?? "t1", options.startup ?? "ok"], {
    stdio: ["pipe", "pipe", "pipe"]
  });
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitForProcessExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processIsAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return !processIsAlive(pid);
}

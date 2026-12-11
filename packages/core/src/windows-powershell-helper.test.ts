import { ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PowerShellHelperRequestError,
  PowerShellHelperStartError,
  PowerShellLineHelper,
  type PowerShellLineHelperOptions
} from "./windows-powershell-helper";
import { processIsAlive, spawnFakeHelperChild, waitForProcessExit } from "./windows-powershell-helper.test-support";

const helpers: PowerShellLineHelper[] = [];

function makeHelper(overrides: Partial<PowerShellLineHelperOptions> & { spawnChild?: () => ChildProcessWithoutNullStreams } = {}) {
  const spawned: ChildProcessWithoutNullStreams[] = [];
  const helper = new PowerShellLineHelper({
    name: "test",
    protocolVersion: "t1",
    requestTimeoutMs: 5_000,
    maxResponseBytes: 1_024,
    startupTimeoutMs: 5_000,
    spawnChild: () => {
      const child = spawnFakeHelperChild();
      spawned.push(child);
      return child;
    },
    ...overrides
  });
  helpers.push(helper);
  return { helper, spawned };
}

afterEach(() => {
  for (const helper of helpers.splice(0)) helper.dispose();
});

describe("PowerShellLineHelper protocol", () => {
  it("answers requests from one reused child", async () => {
    const { helper } = makeHelper();
    const first = await helper.request("pid");
    expect(await helper.request("echo:hello world")).toBe("hello world");
    expect(await helper.request("pid")).toBe(first);
    expect(helper.childrenStarted).toBe(1);
  });

  it("serialises concurrent requests and keeps every answer with its own request", async () => {
    const { helper } = makeHelper();
    const answers = await Promise.all([
      helper.request("slow:80"),
      helper.request("echo:b"),
      helper.request("echo:c"),
      helper.request("pid")
    ]);
    expect(answers.slice(0, 3)).toEqual(["slow", "b", "c"]);
    expect(Number(answers[3])).toBeGreaterThan(0);
    expect(helper.childrenStarted).toBe(1);
  });

  it("rejects a payload that is not printable ASCII before anything is written", async () => {
    const { helper, spawned } = makeHelper();
    for (const payload of ["tab\there", "line\nbreak", "café", "nul\u0000"]) {
      await expect(helper.request(payload)).rejects.toBeInstanceOf(PowerShellHelperRequestError);
    }
    expect(spawned).toHaveLength(0);
  });

  it("reports a script-level ERR as a request failure and keeps the child", async () => {
    const { helper } = makeHelper();
    const pid = await helper.request("pid");
    await expect(helper.request("err:not a directory")).rejects.toThrow(/not a directory/);
    expect(await helper.request("pid")).toBe(pid);
  });
});

describe("PowerShellLineHelper failure policy", () => {
  it("fails a request when the child crashes mid-request and starts a clean child next time", async () => {
    const { helper } = makeHelper();
    const pid = Number(await helper.request("pid"));
    await expect(helper.request("crash")).rejects.toBeInstanceOf(PowerShellHelperRequestError);
    const next = Number(await helper.request("pid"));
    expect(next).not.toBe(pid);
    expect(helper.childrenStarted).toBe(2);
  });

  it("kills a child that exceeds the request timeout and does not reuse it", async () => {
    const { helper } = makeHelper({ requestTimeoutMs: 150 });
    const pid = Number(await helper.request("pid"));
    await expect(helper.request("hang")).rejects.toThrow(/timed out/);
    expect(await waitForProcessExit(pid)).toBe(true);
    expect(Number(await helper.request("pid"))).not.toBe(pid);
  });

  it("covers writing a large request by the request deadline when the child stops reading", async () => {
    let starts = 0;
    const children: ChildProcessWithoutNullStreams[] = [];
    const { helper } = makeHelper({
      requestTimeoutMs: 300,
      spawnChild: () => {
        const child = spawnFakeHelperChild({ startup: starts === 0 ? "noread" : "ok" });
        starts += 1;
        children.push(child);
        return child;
      }
    });
    const began = Date.now();
    // Far beyond any pipe buffer, so the write itself cannot complete while nothing reads.
    await expect(helper.request(`echo:${"x".repeat(2 * 1024 * 1024)}`)).rejects.toThrow(/request write timed out/);
    expect(Date.now() - began).toBeLessThan(5_000);
    expect(await waitForProcessExit(children[0]!.pid!)).toBe(true);
    // The stuck request does not hold up the ones queued behind it: a fresh child answers them.
    expect(await helper.request("echo:after")).toBe("after");
    expect(helper.childrenStarted).toBe(2);
  }, 60_000);

  it("gives one deadline to the write and the answer together", async () => {
    vi.useFakeTimers();
    try {
      const first = timedHelperChild(250, 250);
      const next = timedHelperChild(0, 0);
      const spawnChild = vi.fn()
        .mockImplementationOnce(first.spawn)
        .mockImplementationOnce(next.spawn);
      const { helper } = makeHelper({ requestTimeoutMs: 400, spawnChild });
      const outcome = helper.request("first").catch((error: unknown) => error);
      const queued = helper.request("next").catch((error: unknown) => error);

      // Each phase fits 400 ms on its own. A fresh response budget would accept the reply at 500 ms.
      await vi.advanceTimersByTimeAsync(399);
      expect(first.kill).not.toHaveBeenCalled();
      expect(spawnChild).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(101);
      expect(await outcome).toBeInstanceOf(PowerShellHelperRequestError);
      expect(await outcome).toHaveProperty("message", expect.stringMatching(/request timed out after 150 ms/));
      expect(first.kill).toHaveBeenCalledOnce();
      await expect(queued).resolves.toBe("next");
      expect(helper.childrenStarted).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["wrongid", "garbage", "huge"])("treats a %s response as a protocol violation and destroys the child", async (payload) => {
    const { helper } = makeHelper();
    const pid = Number(await helper.request("pid"));
    await expect(helper.request(payload)).rejects.toBeInstanceOf(PowerShellHelperRequestError);
    expect(await waitForProcessExit(pid)).toBe(true);
    expect(Number(await helper.request("pid"))).not.toBe(pid);
  });

  it("never lets a stray extra line stand in for a later answer", async () => {
    const { helper } = makeHelper();
    const pid = Number(await helper.request("pid"));
    await helper.request("extra").catch(() => undefined);
    // The stray second line may reach us before or after the next request is written. Either way
    // it can only produce a refusal of that request, never an answer for it.
    const next = await helper.request("echo:fresh").catch((error: unknown) => error);
    if (typeof next === "string") expect(next).toBe("fresh");
    else expect(next).toBeInstanceOf(PowerShellHelperRequestError);
    expect(await helper.request("echo:later")).toBe("later");
    expect(await waitForProcessExit(pid)).toBe(true);
  });

  it("repeats a request once on a fresh child when the reused child was already dead at write time", async () => {
    const { helper, spawned } = makeHelper();
    const pid = Number(await helper.request("pid"));
    spawned[0]!.stdin.destroy();
    const next = Number(await helper.request("pid"));
    expect(next).not.toBe(pid);
    expect(helper.childrenStarted).toBe(2);
    expect(await waitForProcessExit(pid)).toBe(true);
  });

  it("replaces a child that exited between requests without failing the next request", async () => {
    const { helper } = makeHelper();
    expect(await helper.request("reply-then-exit")).toBe("bye");
    await new Promise((resolve) => setTimeout(resolve, 150));
    // The exited child is found dead at acquire time and replaced, not treated as a failure.
    expect(Number(await helper.request("pid"))).toBeGreaterThan(0);
    expect(helper.childrenStarted).toBe(2);
  });

  it("reports start failures distinctly and backs off instead of retrying every request", async () => {
    let attempts = 0;
    const { helper } = makeHelper({
      startFailureBackoffMs: 60_000,
      spawnChild: () => {
        attempts += 1;
        return spawnFakeHelperChild({ startup: "exit" });
      }
    });
    await expect(helper.request("pid")).rejects.toBeInstanceOf(PowerShellHelperStartError);
    await expect(helper.request("pid")).rejects.toThrow(/backed off/);
    expect(attempts).toBe(1);
  });

  it.each(["silent", "wrong-version"] as const)("treats a %s startup as a start failure", async (startup) => {
    let child: ChildProcessWithoutNullStreams | undefined;
    const { helper } = makeHelper({
      startupTimeoutMs: 200,
      spawnChild: () => (child = spawnFakeHelperChild({ startup }))
    });
    await expect(helper.request("pid")).rejects.toBeInstanceOf(PowerShellHelperStartError);
    expect(await waitForProcessExit(child!.pid!)).toBe(true);
  });

  it("reports a spawn that throws as a start failure", async () => {
    const { helper } = makeHelper({ spawnChild: () => { throw new Error("no such executable"); } });
    await expect(helper.request("pid")).rejects.toThrow(/no such executable/);
  });

  it("retries the start after the backoff has passed", async () => {
    let fail = true;
    const { helper } = makeHelper({
      startFailureBackoffMs: 50,
      spawnChild: () => spawnFakeHelperChild({ startup: fail ? "exit" : "ok" })
    });
    await expect(helper.request("pid")).rejects.toBeInstanceOf(PowerShellHelperStartError);
    fail = false;
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(Number(await helper.request("pid"))).toBeGreaterThan(0);
  });
});

describe("PowerShellLineHelper lifetime", () => {
  it("stops an idle child and starts a new one on demand", async () => {
    const { helper } = makeHelper({ idleTimeoutMs: 60 });
    const pid = Number(await helper.request("pid"));
    expect(await waitForProcessExit(pid)).toBe(true);
    expect(Number(await helper.request("pid"))).not.toBe(pid);
  });

  it("stops the child on dispose", async () => {
    const { helper } = makeHelper();
    const pid = Number(await helper.request("pid"));
    helper.dispose();
    expect(await waitForProcessExit(pid)).toBe(true);
  });

  it("neither keeps its host process alive nor outlives it", async () => {
    const { spawn } = await import("node:child_process");
    const source = String.raw`
      import("./windows-powershell-helper.ts").then(async ({ PowerShellLineHelper }) => {
        const { spawnFakeHelperChild } = await import("./windows-powershell-helper.test-support.ts");
        const helper = new PowerShellLineHelper({ name: "t", protocolVersion: "t1", requestTimeoutMs: 5000, maxResponseBytes: 1024, spawnChild: () => spawnFakeHelperChild() });
        process.stdout.write(await helper.request("pid") + "\n");
      });
    `;
    const host = spawn(process.execPath, ["--import", "tsx", "-e", source], { cwd: import.meta.dirname, stdio: ["ignore", "pipe", "inherit"] });
    let output = "";
    host.stdout.on("data", (chunk) => { output += String(chunk); });
    const code = await new Promise<number | null>((resolve) => {
      const timer = setTimeout(() => { host.kill(); resolve(null); }, 20_000);
      host.on("exit", (exitCode) => { clearTimeout(timer); resolve(exitCode); });
    });
    expect(code).toBe(0);
    const childPid = Number(output.trim());
    expect(childPid).toBeGreaterThan(0);
    expect(await waitForProcessExit(childPid)).toBe(true);
    expect(processIsAlive(childPid)).toBe(false);
  }, 60_000);
});

function timedHelperChild(writeMs: number, replyMs: number) {
  const stdout = new PassThrough();
  const kill = vi.fn(() => {
    stdout.destroy();
    return true;
  });
  const stdin = new Writable({
    write(chunk, _encoding, done) {
      const [id, payload] = String(chunk).trimEnd().split("\t");
      setTimeout(() => {
        done();
        setTimeout(() => { stdout.write(`${id}\tOK\t${payload}\n`); }, replyMs);
      }, writeMs);
    }
  });
  return {
    kill,
    spawn: () => {
      const child = Object.assign(new ChildProcess(), { stdin, stdout, stderr: new PassThrough(), kill });
      queueMicrotask(() => { stdout.write("0\tREADY\tt1\n"); });
      return child;
    }
  };
}

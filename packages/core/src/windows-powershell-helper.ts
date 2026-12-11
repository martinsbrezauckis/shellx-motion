/**
 * A bounded, long-lived Windows PowerShell child that answers one fixed, static query per request.
 *
 * WHY
 * ---
 * Windows has no in-process way to read a directory's raw DACL or the process inventory, so Motion
 * asks Windows PowerShell. Starting `powershell.exe` costs 0.2-0.4 s of wall time each time, and a
 * browser render session admits a new output route (one DACL query) for almost every file it
 * writes. A measured single-session test started 244 PowerShell processes; the same host runs the
 * identical query in a warm process in a few milliseconds. This module keeps ONE such process per
 * query kind alive and talks to it over a line protocol, so the per-request cost is the query and
 * not the process start.
 *
 * DESIGN
 * ------
 * - One instance owns at most one child. Requests are strictly serialised (one in flight), so a
 *   response can only belong to the request that is waiting for it.
 * - The child's script is a fixed constant owned by the caller of this class. It is passed on the
 *   command line exactly as the one-shot spawn passes it today, and it is never built from request
 *   data. Request data (for example directory paths) travels ONLY as data on stdin, as printable
 *   ASCII (the caller escapes anything else as JSON `\uXXXX`), and the script parses it as JSON and
 *   uses it as a literal value. Nothing in this class or in the scripts evaluates caller text.
 * - Wire format, one line each way, fields separated by a single TAB:
 *     startup   child  -> `0 TAB READY TAB <protocolVersion>`
 *     request   parent -> `<id> TAB <payload>`
 *     response  child  -> `<id> TAB OK TAB <body>`  or  `<id> TAB ERR TAB <message>`
 *   The id is a counter owned here; a response with any other id, any extra line, a line over the
 *   size budget, or unparseable framing is a protocol violation that destroys the child.
 * - A helper never caches an answer. Each request makes the child perform the whole query again,
 *   so what the caller reads is as fresh as a one-shot spawn would have read it. Admission logic
 *   that brackets the query with its own before/after identity capture keeps that bracket.
 *
 * FAILURE POLICY (fail closed, but never silently slower than before)
 * ------------------------------------------------------------------
 * - The child cannot be started or never says READY: `PowerShellHelperStartError`. The class then
 *   refuses to try again for `startFailureBackoffMs`, so a broken host does not pay a start timeout
 *   per request. The CALLER decides what that means; the security callers fall back to the original
 *   one-shot spawn, which has its own timeout and its own refusal behaviour.
 * - The child fails after a request was sent (timeout, crash, protocol violation, ERR answer):
 *   `PowerShellHelperRequestError`. The caller refuses the request exactly as it refuses a failed
 *   one-shot. A timed-out or violated child is killed, never reused; the next request starts a new
 *   child. An ERR answer leaves the child alive, because the script catches per-request failures.
 * - The only automatic retry is when a REUSED child turns out to be already dead while the request
 *   is being written (the OS or a tool killed it while idle). Nothing was answered, the query is a
 *   read, and it is repeated once on a fresh child.
 *
 * WHY THIS IS NOT A WEAKER ADMISSION THAN ONE SPAWN PER QUERY
 * ------------------------------------------------------------
 * - Same query: the helper script embeds the one-shot script's per-directory query text verbatim
 *   (a test pins both), and the callers' parsing, evaluation and before/after identity checks run
 *   on the answer unchanged.
 * - Same authority: the executable is resolved by `resolveWindowsSystemExecutable` exactly as before
 *   and the child runs with this process's own token; it holds no state a caller could steer.
 * - Same freshness: nothing is cached across requests, so a DACL changed between two admissions is
 *   read afresh by the second.
 * - No text injection: a path is data in a JSON string that the script feeds to `-LiteralPath`;
 *   the script has no code path that evaluates request text, and it is one fixed line.
 * - No silent success: an answer is accepted only as the single, id-matched line for the one request
 *   in flight; anything else destroys the child and refuses the request.
 *
 * LIFETIME
 * --------
 * The child is unref'd while idle, so it never keeps a Node process alive. It is killed after
 * `idleTimeoutMs` without requests, on `process` exit, and, as a last line of defence, it ends by
 * itself when its stdin closes because the parent died (the scripts leave their loop on EOF).
 */
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { DeadlineError, untilDeadline } from "./windows-powershell-deadline";

/** The helper child could not be started or did not complete its handshake. Callers may fall back. */
export class PowerShellHelperStartError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PowerShellHelperStartError";
    Object.setPrototypeOf(this, PowerShellHelperStartError.prototype);
  }
}

/** A request that reached (or may have reached) the child did not complete. Callers must refuse. */
export class PowerShellHelperRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PowerShellHelperRequestError";
    Object.setPrototypeOf(this, PowerShellHelperRequestError.prototype);
  }
}

export interface PowerShellLineHelperOptions {
  /** Short label for diagnostics; never used to select behaviour. */
  name: string;
  /** Spawn the fixed child (stdin, stdout and stderr piped). Called lazily, once per child. */
  spawnChild: () => ChildProcessWithoutNullStreams;
  /** Version the child's script announces in its READY line; a mismatch is a start failure. */
  protocolVersion: string;
  /** Upper bound on one request, measured from the moment it is written. */
  requestTimeoutMs: number;
  /** Upper bound on one response line. */
  maxResponseBytes: number;
  startupTimeoutMs?: number;
  idleTimeoutMs?: number;
  startFailureBackoffMs?: number;
}

type LineWaiter = { resolve: (line: string) => void; reject: (error: Error) => void };

class HelperSession {
  readonly lines: string[] = [];
  failure: Error | null = null;
  private waiter: LineWaiter | null = null;
  private pendingText = "";
  private stderrTail = "";
  private firstChunk = true;

  constructor(readonly child: ChildProcessWithoutNullStreams, private readonly maxLineBytes: number) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.acceptOutput(chunk));
    child.stdout.on("error", (error) => this.fail(new Error(`output stream failed (${error.message})`)));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-512);
    });
    child.stderr.on("error", () => undefined);
    child.stdin.on("error", (error) => this.fail(new Error(`input stream failed (${error.message})`)));
    child.on("error", (error) => this.fail(new Error(`process error (${error.message})`)));
    child.on("exit", (code, signal) => this.fail(new Error(`process exited (${code ?? signal ?? "unknown"})`)));
    this.setIdleReferences(true);
  }

  get alive(): boolean {
    return this.failure === null;
  }

  /** The child and its pipes keep the event loop alive only while a request is waiting. */
  setIdleReferences(idle: boolean): void {
    const handles = [this.child, this.child.stdin, this.child.stdout, this.child.stderr] as Array<{ ref?: () => void; unref?: () => void }>;
    for (const handle of handles) (idle ? handle.unref : handle.ref)?.call(handle);
  }

  diagnostic(): string {
    const text = this.stderrTail.replace(/[^\x20-\x7e]+/g, " ").trim();
    return text ? ` stderr: ${text}` : "";
  }

  write(line: string): Promise<void> {
    if (!this.alive) return Promise.reject(this.failure!);
    return new Promise((resolve, reject) => {
      this.child.stdin.write(line, "ascii", (error) => (error ? reject(new Error(`input write failed (${error.message})`)) : resolve()));
    });
  }

  nextLine(timeoutMs: number, label: string): Promise<string> {
    const ready = this.lines.shift();
    if (ready !== undefined) return Promise.resolve(ready);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error(`${label} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.waiter = {
        resolve: (line) => { clearTimeout(timer); resolve(line); },
        reject: (error) => { clearTimeout(timer); reject(error); }
      };
    });
  }

  destroy(): void {
    this.fail(new Error("helper destroyed"));
    this.child.stdin.destroy();
    try {
      this.child.kill();
    } catch {
      // The process is already gone.
    }
  }

  private acceptOutput(chunk: string): void {
    if (this.firstChunk) {
      this.firstChunk = false;
      chunk = chunk.replace(/^\uFEFF/, "");
    }
    this.pendingText += chunk;
    for (;;) {
      const newline = this.pendingText.indexOf("\n");
      if (newline < 0) break;
      const line = this.pendingText.slice(0, newline).replace(/\r$/, "");
      this.pendingText = this.pendingText.slice(newline + 1);
      if (line.length > this.maxLineBytes) return this.fail(new Error("response line exceeds the size budget"));
      this.deliver(line);
    }
    if (this.pendingText.length > this.maxLineBytes) this.fail(new Error("response line exceeds the size budget"));
  }

  private deliver(line: string): void {
    const waiter = this.waiter;
    if (waiter) {
      this.waiter = null;
      waiter.resolve(line);
    } else {
      this.lines.push(line);
    }
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.reject(error);
  }
}

const liveSessions = new Set<HelperSession>();
let exitHookInstalled = false;

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const session of liveSessions) session.destroy();
  });
}

export class PowerShellLineHelper {
  private session: HelperSession | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private nextId = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private startBlockedUntil = 0;
  private spawned = 0;

  constructor(private readonly options: PowerShellLineHelperOptions) {}

  /** How many children this instance has started. Exposed so tests and traces can prove reuse. */
  get childrenStarted(): number {
    return this.spawned;
  }

  /**
   * Send one printable-ASCII payload and return the child's OK body.
   * Rejects with PowerShellHelperStartError (no request was sent) or PowerShellHelperRequestError.
   */
  request(payload: string): Promise<string> {
    if (!/^[\x20-\x7e]*$/.test(payload)) {
      return Promise.reject(new PowerShellHelperRequestError(`${this.options.name} helper payload must be printable ASCII.`));
    }
    const run = this.tail.then(() => this.execute(payload));
    this.tail = run.catch(() => undefined);
    return run;
  }

  /** Stop the child now. A later request starts a new one. */
  dispose(): void {
    this.clearIdleTimer();
    this.discard(this.session);
  }

  private async execute(payload: string): Promise<string> {
    this.clearIdleTimer();
    for (let attempt = 0; ; attempt += 1) {
      const { session, reused } = await this.acquire();
      session.setIdleReferences(false);
      let answer: { status: "OK" | "ERR"; body: string };
      try {
        answer = await this.exchange(session, payload);
      } catch (error) {
        this.discard(session);
        if (error instanceof StaleChildError && reused && attempt === 0) continue;
        throw new PowerShellHelperRequestError(`${this.options.name} helper request failed (${(error as Error).message}).${session.diagnostic()}`);
      }
      session.setIdleReferences(true);
      this.armIdleTimer(session);
      if (answer.status === "ERR") throw new PowerShellHelperRequestError(`${this.options.name} helper query failed (${answer.body}).`);
      return answer.body;
    }
  }

  private async exchange(session: HelperSession, payload: string): Promise<{ status: "OK" | "ERR"; body: string }> {
    const id = (this.nextId = (this.nextId % 0x7fff_ffff) + 1);
    // One deadline covers writing the request AND waiting for the answer: a child that is alive but
    // has stopped reading would otherwise block a request larger than the pipe buffer in the write.
    const deadline = Date.now() + this.options.requestTimeoutMs;
    const written = session.write(`${id}\t${payload}\n`);
    try {
      await untilDeadline(written, this.options.requestTimeoutMs, "request write");
    } catch (error) {
      if (error instanceof DeadlineError) throw error;
      throw new StaleChildError((error as Error).message);
    }
    const line = await session.nextLine(Math.max(1, deadline - Date.now()), "request");
    const first = line.indexOf("\t");
    const second = first < 0 ? -1 : line.indexOf("\t", first + 1);
    if (first < 0 || second < 0 || line.slice(0, first) !== String(id) || session.lines.length > 0) {
      throw new Error("malformed or unexpected response");
    }
    const status = line.slice(first + 1, second);
    if (status !== "OK" && status !== "ERR") throw new Error("unknown response status");
    return { status, body: line.slice(second + 1) };
  }

  private async acquire(): Promise<{ session: HelperSession; reused: boolean }> {
    if (this.session?.alive && this.session.lines.length === 0) return { session: this.session, reused: true };
    this.discard(this.session);
    if (Date.now() < this.startBlockedUntil) {
      throw new PowerShellHelperStartError(`${this.options.name} helper start is backed off after a recent failure.`);
    }
    let session: HelperSession | null = null;
    try {
      installExitHook();
      this.spawned += 1;
      session = new HelperSession(this.options.spawnChild(), this.options.maxResponseBytes);
      const started = session;
      liveSessions.add(started);
      started.child.once("exit", () => liveSessions.delete(started));
      const ready = await started.nextLine(this.options.startupTimeoutMs ?? 15_000, "startup");
      if (ready !== `0\tREADY\t${this.options.protocolVersion}`) throw new Error("unexpected startup handshake");
      this.session = started;
      return { session: started, reused: false };
    } catch (error) {
      const detail = session?.diagnostic() ?? "";
      if (session) {
        liveSessions.delete(session);
        session.destroy();
      }
      this.startBlockedUntil = Date.now() + (this.options.startFailureBackoffMs ?? 30_000);
      throw new PowerShellHelperStartError(`${this.options.name} helper could not start (${(error as Error).message}).${detail}`);
    }
  }

  private discard(session: HelperSession | null): void {
    if (!session) return;
    liveSessions.delete(session);
    if (this.session === session) this.session = null;
    session.destroy();
  }

  private armIdleTimer(session: HelperSession): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => this.discard(session), this.options.idleTimeoutMs ?? 30_000);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }
}

/** The child was already dead when the request was written: nothing was answered. */
class StaleChildError extends Error {}

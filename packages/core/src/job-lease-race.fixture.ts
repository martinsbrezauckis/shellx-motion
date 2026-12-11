/**
 * One contender in the real-process admission race, used by `job-lease-cross-process-admission.test.ts`.
 *
 * Role: stand in for one independent Motion process (a Cut agent, a Design Studio agent, a CLI
 * invocation) that wants a machine-wide slot. Several of these are started together; every round
 * they all begin at the same wall-clock instant, announce a job, claim with the same retry shape the
 * job governor uses, and then hold the slot briefly while checking that nobody else holds one too.
 *
 * The overlap check does not trust the lease directory under test. A holder creates a marker file in
 * a directory of its own only AFTER its claim returned `admitted`, looks at how many markers exist,
 * keeps its marker for the whole hold, looks again, and removes the marker BEFORE it releases the
 * lease. Markers therefore exist only inside true holding intervals, so more markers than the limit
 * is a real oversubscription rather than a measurement artefact.
 *
 * Run with `tsx` (Node cannot load the TypeScript sources of the workspace by itself).
 *
 * `clockJitterMs` makes each reading of this process's clock run up to that many milliseconds early.
 * Request time is the primary admission order, so a process whose clock reads early ranks ahead of
 * peers it actually asked after — the same effect as a slow publisher or a skewed clock, and the
 * precondition for the late-publisher interleaving the unit tests force deterministically.
 *
 * Usage: tsx job-lease-race.fixture.ts <leaseRoot> <markerRoot> <violationLog> <label> <limit> <startAtMs> <rounds> <periodMs> <holdMs> <clockJitterMs>
 */
import { appendFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { MotionJobLeaseDirectory } from "./job-lease";

const [leaseRoot, markerRoot, violationLog, label, limitText, startAtText, roundsText, periodText, holdText, jitterText] = process.argv.slice(2);
const limit = Number(limitText);
const startAtMs = Number(startAtText);
const rounds = Number(roundsText);
const periodMs = Number(periodText);
const holdMs = Number(holdText);
const clockJitterMs = Number(jitterText ?? 0);
// A contended Windows round can take most of 20 s under load (ACL checks on every lease operation).
const GIVE_UP_AFTER_MS = process.platform === "win32" ? 90_000 : 20_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Coarse sleep, then a short spin, so every contender leaves the starting line within ~1 ms. */
async function waitUntil(targetMs: number): Promise<void> {
  while (targetMs - Date.now() > 3) await sleep(1);
  while (Date.now() < targetMs) { /* spin the last few milliseconds */ }
}

async function markerCount(): Promise<number> {
  return (await readdir(markerRoot)).length;
}

async function flag(message: string): Promise<void> {
  await appendFile(violationLog, `${message}\n`);
}

await mkdir(markerRoot, { recursive: true });
const leases = new MotionJobLeaseDirectory({ leaseRoot, now: () => Date.now() - Math.floor(Math.random() * (clockJitterMs + 1)) });
let admittedRounds = 0;
let retries = 0;
let uncoordinated = 0;

for (let round = 0; round < rounds; round += 1) {
  await waitUntil(startAtMs + round * periodMs);
  const jobId = `${label}-r${round}`;
  const run = await leases.announce({ jobId, lane: "ffmpeg", operation: "render.final", visibility: "internal" });
  if (!run) {
    await flag(`${jobId}: announce returned no run`);
    continue;
  }
  const deadline = Date.now() + GIVE_UP_AFTER_MS;
  let admitted = false;
  while (!admitted && Date.now() < deadline) {
    const claim = await leases.claim({ jobId, lane: "ffmpeg", operation: "render.final", limit, run, retainPending: true });
    if (!claim.machineWide) {
      uncoordinated += 1;
      await flag(`${jobId}: claim reported machineWide=false`);
      break;
    }
    admitted = claim.admitted;
    if (!admitted) {
      retries += 1;
      await sleep(2 + Math.random() * 10);
    }
  }
  if (!admitted) {
    await leases.release(run);
    if (uncoordinated === 0) await flag(`${jobId}: never admitted within ${GIVE_UP_AFTER_MS}ms`);
    continue;
  }
  admittedRounds += 1;
  const marker = join(markerRoot, `${jobId}.held`);
  await writeFile(marker, `${process.pid}\n`, { flag: "wx" });
  const atStart = await markerCount();
  await sleep(holdMs);
  const atEnd = await markerCount();
  if (atStart > limit || atEnd > limit) await flag(`${jobId}: ${Math.max(atStart, atEnd)} holders under a limit of ${limit}`);
  await rm(marker, { force: true });
  await leases.release(run);
}

process.stdout.write(`${JSON.stringify({ label, admittedRounds, retries, uncoordinated })}\n`);

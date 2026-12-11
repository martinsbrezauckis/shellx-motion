/**
 * Wait until `started` resolves, but fail at once if `operation` settles first.
 *
 * A test that drives an operation with a fake stalled step usually waits for the step to begin.
 * When the operation instead fails or finishes before reaching it (a setup or admission error, a
 * host that refuses the route), waiting on the step alone hangs until the test limit and hides the
 * real cause. This rejects with the operation's own error, or with a description of what it
 * returned, as soon as the operation settles early.
 */
export async function waitUntilStarted(started: Promise<unknown>, operation: Promise<unknown>, what: string): Promise<void> {
  const settledEarly = operation.then(
    (value) => { throw new Error(`${what} settled before it started: ${String(JSON.stringify(value) ?? value).slice(0, 300)}`); },
    (error: unknown) => { throw error; },
  );
  settledEarly.catch(() => undefined);
  await Promise.race([started, settledEarly]);
}

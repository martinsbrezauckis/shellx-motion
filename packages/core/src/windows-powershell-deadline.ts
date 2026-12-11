/** A step of a helper request did not finish by its deadline: the child is destroyed, not reused. */
export class DeadlineError extends Error {}

/** Settle with `operation`, or reject with a DeadlineError after `timeoutMs`; the operation is not cancelled. */
export function untilDeadline<T>(operation: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new DeadlineError(`${label} timed out after ${timeoutMs} ms`)), timeoutMs);
    operation.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => { clearTimeout(timer); reject(error); }
    );
  });
}

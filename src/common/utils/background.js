import { waitUntil } from '@vercel/functions';

const pending = new Set();

/**
 * Lets `promise` finish after the response has been sent. Vercel may freeze a function
 * once it responds, so a bare un-awaited promise can be lost; waitUntil keeps it alive.
 * Off Vercel it just runs. Only for work that handles its own errors and that the
 * response doesn't depend on — never for payments, refunds or stock.
 */
export function runInBackground(promise) {
  pending.add(promise);
  const done = promise.catch(() => {}).finally(() => pending.delete(promise));
  waitUntil(done);
}

/** Waits for everything started so far — for scripts and checks that look at the results. */
export async function settleBackground() {
  while (pending.size) await Promise.allSettled(pending);
}

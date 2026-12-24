import type { Clock } from "../core/types.js";

/** What can end a {@link pause} early. */
export interface PauseOptions {
  /** The pause ends as soon as this settles. It must never reject. */
  readonly until?: Promise<unknown>;
  /** The pause ends when this aborts. */
  readonly signal?: AbortSignal;
}

/**
 * Waits up to `ms` on the injected clock, ending early when `until` settles
 * or `signal` aborts. It never rejects and always cancels its timer, so a
 * wait that ended early leaves nothing behind that could fire later.
 */
export async function pause(clock: Clock, ms: number, options: PauseOptions = {}): Promise<void> {
  const inner = new AbortController();
  const onAbort = (): void => {
    inner.abort();
  };
  if (options.signal?.aborted === true) inner.abort();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  const sleep = clock.sleep(ms, inner.signal).catch(() => undefined);
  try {
    await (options.until === undefined ? sleep : Promise.race([sleep, options.until]));
  } finally {
    inner.abort();
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Delay before the supervisor starts another generation after `failures`
 * consecutive failures with no live generation: nothing for the first
 * attempt, then doubling from `baseMs` up to `maxMs`. The cap keeps a
 * permanently broken build from spinning while still recovering by itself.
 */
export function restartDelay(failures: number, baseMs: number, maxMs: number): number {
  if (failures <= 0) return 0;
  return Math.min(baseMs * 2 ** Math.min(failures - 1, 30), maxMs);
}

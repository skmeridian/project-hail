import { AsyncLocalStorage } from "node:async_hooks";

const current = new AsyncLocalStorage<() => Promise<void>>();

/**
 * Runs a piece of work whose outward writes need a check of their own.
 * Everything the work starts asynchronously carries the check with it, so
 * the code in between need not know of it and cannot forget it.
 *
 * @param check throws when the work may not send anything any more
 */
export function withSendCheck<T>(check: () => Promise<void>, work: () => Promise<T>): Promise<T> {
  return current.run(check, work);
}

/**
 * Runs a part of that work with one check more: before anything is sent, the
 * check of the work around it is asked first, then this one.
 */
export function withFurtherSendCheck<T>(
  check: () => Promise<void>,
  work: () => Promise<T>,
): Promise<T> {
  const around = current.getStore();
  return current.run(async () => {
    await around?.();
    await check();
  }, work);
}

/** What a check threw. Kept apart, because a check may throw an error that also has other causes. */
const refusals = new WeakSet<object>();

/** True for an error that a send check threw: what it was asked for was not sent. */
export function isSendRefusal(error: unknown): boolean {
  return typeof error === "object" && error !== null && refusals.has(error);
}

/**
 * Asks the check of the work this runs in; does nothing outside one, as in a
 * command a person started. Call it immediately before something leaves the host.
 *
 * @throws whatever the check throws; nothing may be sent then.
 */
export async function assertMaySend(): Promise<void> {
  try {
    await current.getStore()?.();
  } catch (error) {
    if (typeof error === "object" && error !== null) refusals.add(error);
    throw error;
  }
}

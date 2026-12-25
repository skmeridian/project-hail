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
 * Asks the check of the work this runs in; does nothing outside one, as in a
 * command a person started. Call it immediately before something leaves the host.
 *
 * @throws whatever the check throws; nothing may be sent then.
 */
export async function assertMaySend(): Promise<void> {
  await current.getStore()?.();
}

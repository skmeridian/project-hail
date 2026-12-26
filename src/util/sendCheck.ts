import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Throws when the work may not send. `leaving` is true when the request goes
 * out right after it, and false before it may have to wait: a check that was
 * just made by the caller itself need not be made for the second.
 */
export type SendCheck = (leaving: boolean) => Promise<void>;

/** What the work that is running wants to be asked before it sends, and told when it does. */
interface Sender {
  readonly check: SendCheck;
  /** Told that a request of this work is leaving the host now. */
  readonly leaves: () => void;
}

const current = new AsyncLocalStorage<Sender>();

/**
 * Runs a piece of work whose outward writes need a check of their own.
 * Everything the work starts asynchronously carries the check with it, so
 * the code in between need not know of it and cannot forget it. That holds
 * for a request that waits in a queue behind those of other work as well: it
 * is asked about the work that made it.
 *
 * @param check throws when the work may not send anything any more
 */
export function withSendCheck<T>(check: SendCheck, work: () => Promise<T>): Promise<T> {
  return current.run({ check, leaves: () => undefined }, work);
}

/**
 * Runs a part of that work with one check more: before anything is sent, the
 * check of the work around it is asked first, then this one.
 *
 * @param leaves told each time a request of this part passed its last check.
 *   Until then it is certain that this part has sent nothing.
 */
export function withFurtherSendCheck<T>(
  check: SendCheck,
  work: () => Promise<T>,
  leaves?: () => void,
): Promise<T> {
  const around = current.getStore();
  const sender: Sender = {
    check: async (leaving) => {
      await around?.check(leaving);
      await check(leaving);
    },
    leaves: () => {
      around?.leaves();
      leaves?.();
    },
  };
  return current.run(sender, work);
}

/** What a check threw. Kept apart, because a check may throw an error that also has other causes. */
const refusals = new WeakSet<object>();

/** True for an error that a send check threw: what it was asked for was not sent. */
export function isSendRefusal(error: unknown): boolean {
  return typeof error === "object" && error !== null && refusals.has(error);
}

/**
 * Asks the check of the work this runs in; does nothing outside one, as in a
 * command a person started. Call it before a write is handed on, so that one
 * that may not go out does not wait in line first. What sends the request
 * asks again: {@link assertMayLeave}.
 *
 * @throws whatever the check throws; nothing may be sent then.
 */
export function assertMaySend(): Promise<void> {
  return ask(false);
}

async function ask(leaving: boolean): Promise<void> {
  try {
    await current.getStore()?.check(leaving);
  } catch (error) {
    if (typeof error === "object" && error !== null) refusals.add(error);
    throw error;
  }
}

/**
 * {@link assertMaySend} for the last moment: call it directly before the
 * request, after every wait. When it returns, the request counts as sent.
 * Whatever sends must call it, by HTTP or not: "nothing left" is concluded
 * from its silence. Two places do, `FetchTransport` and `sendWhenLive`.
 */
export async function assertMayLeave(): Promise<void> {
  await ask(true);
  current.getStore()?.leaves();
}

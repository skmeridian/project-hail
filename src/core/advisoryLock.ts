import type { Db } from "./db.js";
import { TransientError } from "./types.js";

/** How often a waiter asks again while somebody else holds the lock. */
const RETRY_MS = 250;

/** What {@link createAdvisoryLock} may be given besides the database. */
export interface AdvisoryLockOptions {
  readonly retryMs?: number;
}

/** What a holder waits on: it settles when the lock is given back. */
interface Hold {
  readonly given: Promise<void>;
  readonly giveBack: () => void;
}

function hold(): Hold {
  let giveBack: () => void = () => undefined;
  const given = new Promise<void>((resolve) => {
    giveBack = resolve;
  });
  return { given, giveBack };
}

/** Sleeps, and wakes early with the signal's reason when it aborts. */
async function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
  signal?.throwIfAborted();
}

/** Gives the lock back. */
type Release = () => Promise<void>;

/**
 * Asks once for the lock that {@link createAdvisoryLock} takes, and does not
 * wait: null when somebody holds it. Both take the same lock for the same
 * key, and what is said there about a lost connection holds here.
 */
export function createTryAdvisoryLock(
  db: Pick<Db, "transaction">,
): (key: string) => Promise<Release | null> {
  return (key) => {
    const { given, giveBack } = hold();
    return new Promise((resolve, reject) => {
      const held = db.transaction(async (tx) => {
        const { rows } = await tx.query<{ held: boolean }>(
          "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS held",
          [`workspace:${key}`],
        );
        if (rows[0]?.held !== true) {
          resolve(null);
          return;
        }
        resolve(async () => {
          giveBack();
          try {
            await held;
          } catch (error) {
            throw new TransientError("the connection holding a lock was lost", { cause: error });
          }
        });
        await given;
        // Fails when the connection was lost, so that release reports it.
        await tx.query("SELECT 1");
      });
      held.catch(reject);
    });
  };
}

/**
 * A lock every worker on the same database honours, for work on a directory
 * that several processes share. Keys are hashed; a collision makes two
 * directories wait for each other and does nothing worse.
 *
 * Invariants:
 * - The lock lives as long as one transaction on one connection. A holder
 *   that dies loses its connection, and the lock with it; nothing has to be
 *   cleaned up.
 * - A waiter holds no connection between two attempts, so waiting cannot use
 *   up the pool that the holder needs to finish.
 * - Release rejects with a `TransientError` when the connection was lost
 *   meanwhile: the lock was then not held to the end, and the caller must not
 *   trust what it did under it.
 */
export function createAdvisoryLock(
  db: Pick<Db, "transaction">,
  { retryMs = RETRY_MS }: AdvisoryLockOptions = {},
): (key: string, signal?: AbortSignal) => Promise<() => Promise<void>> {
  const attempt = createTryAdvisoryLock(db);
  return async (key, signal) => {
    for (;;) {
      signal?.throwIfAborted();
      const release = await attempt(key);
      if (release !== null) return release;
      await pause(retryMs, signal);
    }
  };
}

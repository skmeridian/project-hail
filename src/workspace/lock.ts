/** Releases a lock. Idempotent. */
export type ReleaseLock = () => Promise<void>;

/**
 * Takes a lock that other processes and hosts honour, such as a database
 * advisory lock. It resolves once the lock is held and rejects when the
 * signal aborts first. Injected, so this module needs no database.
 */
export type AdvisoryLock = (key: string, signal?: AbortSignal) => Promise<ReleaseLock>;

/**
 * Serialises work on one directory.
 *
 * Two layers: a first-in-first-out queue per key inside this process, then
 * the cross-process lock. Holding the in-process turn before asking for the
 * cross-process lock means one process never competes with itself for it.
 * The cross-process lock is required: several workers share one work root,
 * and a lock that only one process honours would silently not be a lock.
 */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly advisory: AdvisoryLock;

  constructor(advisory: AdvisoryLock) {
    this.advisory = advisory;
  }

  /**
   * Waits for the lock for `key` and returns its release function. A waiter
   * whose signal aborts stops waiting at once and passes its turn on. The
   * caller must call the release function in a `finally`.
   */
  async acquire(key: string, signal?: AbortSignal): Promise<ReleaseLock> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let open: () => void = () => undefined;
    const turn = new Promise<void>((resolve) => {
      open = resolve;
    });
    const tail = previous.then(() => turn);
    this.tails.set(key, tail);
    const leave = (): void => {
      open();
      // Forget the key once nobody is queued behind this holder.
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
    let advisory: ReleaseLock;
    try {
      await waitFor(previous, signal);
      advisory = await this.advisory(key, signal);
    } catch (error) {
      // Those behind this waiter must still wait for the one in front of it.
      void previous.then(leave);
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      try {
        await advisory();
      } finally {
        leave();
      }
    };
  }

  /** Runs `fn` while holding the lock for `key`, and releases it whether `fn` resolved or threw. */
  async withLock<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(key, signal);
    try {
      return await fn();
    } finally {
      await release();
    }
  }

  /** Keys that are held or waited for. Zero when idle; tests use it to prove nothing leaks. */
  get activeKeys(): number {
    return this.tails.size;
  }
}

/** Resolves when `turn` does, or rejects as soon as the signal aborts. */
function waitFor(turn: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return turn;
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void turn.then(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    });
  });
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("aborted while waiting for a workspace lock");
}

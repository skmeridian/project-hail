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
 * the injected cross-process lock. Holding the in-process turn before asking
 * for the cross-process lock means one process never competes with itself
 * for it. Without an injected lock the guarantee is per process only, which
 * is enough for ephemeral workspaces (each job has its own directory) but
 * not for a shared mirror used by several workers on one host.
 */
export class KeyedLock {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly advisory: AdvisoryLock | undefined;

  constructor(advisory?: AdvisoryLock) {
    this.advisory = advisory;
  }

  /**
   * Waits for the lock for `key` and returns its release function. A waiter
   * whose signal aborts gives up its turn without blocking those behind it.
   * The caller must call the release function in a `finally`.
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
    let advisory: ReleaseLock | undefined;
    try {
      await previous;
      if (signal?.aborted === true) throw abortReason(signal);
      advisory = this.advisory === undefined ? undefined : await this.advisory(key, signal);
    } catch (error) {
      leave();
      throw error;
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      try {
        await advisory?.();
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

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error("aborted while waiting for a workspace lock");
}

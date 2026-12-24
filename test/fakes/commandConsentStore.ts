import type {
  CommandConsentEntry,
  CommandConsentRecord,
  CommandConsentStore,
} from "../../src/pipeline/consent/index.js";

/**
 * In-memory `CommandConsentStore`. Models the one behaviour that matters:
 * an entry stays stale from `markStale` until the next `set`. `failNext`
 * makes the next call reject, to exercise fail-closed paths; `calls` records
 * every method call in order.
 */
export class MemoryCommandConsentStore implements CommandConsentStore {
  readonly calls: string[] = [];
  private readonly entries = new Map<string, CommandConsentEntry>();
  private failure: Error | null = null;

  /** The next store call rejects with `error`. */
  failNext(error: Error = new Error("store unavailable")): void {
    this.failure = error;
  }

  get(threadKey: string): Promise<CommandConsentEntry> {
    return this.step(`get ${threadKey}`, () => {
      return this.entries.get(threadKey) ?? { record: null, stale: false };
    });
  }

  markStale(threadKey: string): Promise<void> {
    return this.step(`markStale ${threadKey}`, () => {
      const record = this.entries.get(threadKey)?.record ?? null;
      this.entries.set(threadKey, { record, stale: true });
    });
  }

  set(threadKey: string, record: CommandConsentRecord | null): Promise<void> {
    return this.step(`set ${threadKey}`, () => {
      this.entries.set(threadKey, { record, stale: false });
    });
  }

  private step<T>(call: string, fn: () => T): Promise<T> {
    this.calls.push(call);
    const failure = this.failure;
    if (failure !== null) {
      this.failure = null;
      return Promise.reject(failure);
    }
    return Promise.resolve(fn());
  }
}

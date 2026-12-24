import type { RetryBudgetStore, RetryCounter, RetryScope } from "../../src/core/retryBudget.js";

/** An in-memory retry budget ledger: one counter per `(thread, head, step, counter)`. */
export class MemoryRetryBudget implements RetryBudgetStore {
  private readonly counts = new Map<string, number>();

  spend(scope: RetryScope, counter: RetryCounter): Promise<number> {
    const key = JSON.stringify([scope.threadKey, scope.head, scope.step, counter]);
    const next = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, next);
    return Promise.resolve(next);
  }
}

import type { RetryBudgetStore, RetryCounter, RetryScope } from "../../src/core/retryBudget.js";

/** An in-memory retry budget ledger: one counter per `(thread, head, step, counter)`. */
export class MemoryRetryBudget implements RetryBudgetStore {
  private readonly counts = new Map<string, number>();

  read(scope: RetryScope, counter: RetryCounter): Promise<number> {
    return Promise.resolve(this.counts.get(keyOf(scope, counter)) ?? 0);
  }

  spend(scope: RetryScope, counter: RetryCounter): Promise<number> {
    const key = keyOf(scope, counter);
    const next = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, next);
    return Promise.resolve(next);
  }
}

function keyOf(scope: RetryScope, counter: RetryCounter): string {
  return JSON.stringify([scope.threadKey, scope.head, scope.step, counter]);
}

import type { RetryCounter, RetryScope } from "../../src/core/retryBudget.js";
import type { RetryBudgetStoreExt } from "../../src/core/retryBudgetStore.js";

/** An in-memory retry budget ledger: one counter per `(thread, head, step, counter)`. */
export class MemoryRetryBudget implements RetryBudgetStoreExt {
  private readonly counts = new Map<string, number>();

  spend(scope: RetryScope, counter: RetryCounter): Promise<number> {
    const key = id(scope, counter);
    const next = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, next);
    return Promise.resolve(next);
  }

  peek(scope: RetryScope, counter: RetryCounter): Promise<number> {
    return Promise.resolve(this.counts.get(id(scope, counter)) ?? 0);
  }

  reset(threadKey: string, head: string): Promise<number> {
    const prefix = JSON.stringify([threadKey, head]).slice(0, -1);
    let removed = 0;
    for (const key of [...this.counts.keys()]) {
      if (!key.startsWith(`${prefix},`)) continue;
      this.counts.delete(key);
      removed += 1;
    }
    return Promise.resolve(removed);
  }
}

function id(scope: RetryScope, counter: RetryCounter): string {
  return JSON.stringify([scope.threadKey, scope.head, scope.step, counter]);
}

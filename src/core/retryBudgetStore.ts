import type { Db } from "./db.js";
import { fencedWrite } from "./ownershipFence.js";
import type { FencedStoreOptions, WriteFence } from "./ownershipFence.js";
import type { RetryBudgetStore, RetryCounter, RetryScope } from "./retryBudget.js";

/** {@link RetryBudgetStore} plus resetting, for a trusted retry command. */
export interface RetryBudgetStoreExt extends RetryBudgetStore {
  /**
   * Forgets the counters of one thread at one head (every step), so a
   * trusted human retry starts a fresh budget. @returns how many counters were removed.
   */
  reset(threadKey: string, head: string): Promise<number>;
}

/**
 * Retry budgets on Postgres: one counter per `(thread, head, step, counter)`.
 * The budget lives here, not in a job row or a worker, so it holds across job
 * rows, workers, hosts and run-once invocations, and a new head starts fresh.
 *
 * `spend` is one atomic statement, so two concurrent callers never receive
 * the same value. It is not replayed after a connection loss of unknown
 * outcome (that could spend twice); the caller's job is retried instead.
 *
 * Both writes run behind the ownership fence. The worker spends after the
 * handler has ended, so its store takes a fence over the leases the instance
 * holds now; one that only passes inside a running handler would refuse every
 * spend, and the budget would never fill.
 */
export class PgRetryBudgetStore implements RetryBudgetStoreExt {
  private readonly fence: WriteFence;

  constructor(
    private readonly db: Db,
    options: FencedStoreOptions,
  ) {
    this.fence = options.fence;
  }

  async spend(scope: RetryScope, counter: RetryCounter): Promise<number> {
    const result = await fencedWrite(this.db, this.fence, scope.threadKey, "no-replay", (tx) =>
      tx.query<{ used: number }>(
        `INSERT INTO retry_budget (thread_key, head, step, counter, used)
         VALUES ($1, $2, $3, $4, 1)
         ON CONFLICT (thread_key, head, step, counter)
         DO UPDATE SET used = retry_budget.used + 1, updated_at = now()
         RETURNING used`,
        [scope.threadKey, scope.head, scope.step, counter],
      ),
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error("retry budget: the counter row was not returned");
    return row.used;
  }

  async read(scope: RetryScope, counter: RetryCounter): Promise<number> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ used: number }>(
        `SELECT used FROM retry_budget
         WHERE thread_key = $1 AND head = $2 AND step = $3 AND counter = $4`,
        [scope.threadKey, scope.head, scope.step, counter],
      ),
    );
    return result.rows[0]?.used ?? 0;
  }

  async reset(threadKey: string, head: string): Promise<number> {
    const result = await fencedWrite(this.db, this.fence, threadKey, "replay-safe", (tx) =>
      tx.query(`DELETE FROM retry_budget WHERE thread_key = $1 AND head = $2`, [threadKey, head]),
    );
    return result.rowCount;
  }
}

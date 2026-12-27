import type { Db } from "../../core/db.js";
import { writeState } from "../../core/stateRows.js";
import type { StateStoreOptions } from "../../core/stateRows.js";
import type { StepLedger } from "../handlers/ports.js";
import type { StepKey } from "../stepBudget.js";

/**
 * Step budgets on Postgres: one counter per `(thread, head, step)`. Two
 * concurrent `spend` calls never return the same count. A spend is not
 * replayed after a connection loss of unknown outcome (that could count
 * twice); the caller's job is retried instead.
 */
export class PgStepLedger implements StepLedger {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  async read(key: StepKey): Promise<number> {
    const shadow = this.options.isShadow(key.threadKey);
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ used: number }>(
        `SELECT used FROM step_budget
         WHERE thread_key = $1 AND shadow = $2 AND step = $3 AND head = $4`,
        [key.threadKey, shadow, key.step, key.headSha],
      ),
    );
    return result.rows[0]?.used ?? 0;
  }

  spend(key: StepKey): Promise<number> {
    return writeState(this.db, this.options, key.threadKey, "no-replay", async (tx, shadow) => {
      const result = await tx.query<{ used: number }>(
        `INSERT INTO step_budget (thread_key, shadow, step, head, used) VALUES ($1, $2, $3, $4, 1)
         ON CONFLICT (thread_key, shadow, step, head)
         DO UPDATE SET used = step_budget.used + 1, updated_at = now()
         RETURNING used`,
        [key.threadKey, shadow, key.step, key.headSha],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("step budget: the counter row was not returned");
      return row.used;
    });
  }

  async byHead(threadKey: string, step: string): Promise<Readonly<Record<string, number>>> {
    const shadow = this.options.isShadow(threadKey);
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ head: string; used: number }>(
        `SELECT head, used FROM step_budget WHERE thread_key = $1 AND shadow = $2 AND step = $3`,
        [threadKey, shadow, step],
      ),
    );
    return Object.fromEntries(result.rows.map((row) => [row.head, row.used]));
  }

  async forgive(key: StepKey): Promise<void> {
    await writeState(this.db, this.options, key.threadKey, "replay-safe", (tx, shadow) =>
      tx.query(
        `DELETE FROM step_budget
         WHERE thread_key = $1 AND shadow = $2 AND step = $3 AND head = $4`,
        [key.threadKey, shadow, key.step, key.headSha],
      ),
    );
  }
}

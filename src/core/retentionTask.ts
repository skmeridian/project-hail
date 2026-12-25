import type { Queryable } from "./resourcesPg.js";
import { runRetention } from "./retention.js";
import type { RetentionRule } from "./retention.js";
import type { TickTask } from "./types.js";

/** Id of the task built by {@link retentionTask}. */
export const RETENTION_TASK_ID = "retention";

/**
 * The tick task that deletes database rows past their retention.
 *
 * Invariants:
 * - It needs no ownership lease and decides nothing about a pull request.
 *   Any number of hosts may run it at once: each skips the rows another one
 *   is deleting, and a row that is gone is not deleted again.
 * - It is bounded: a backlog is worked off over several ticks (`more`).
 * - A table that could not be cleaned fails the task, after every other table
 *   had its turn. Otherwise a rule that never deletes would go unnoticed.
 */
export function retentionTask(
  db: Queryable,
  rules: readonly RetentionRule[],
  batchSize: number,
): TickTask {
  return {
    id: RETENTION_TASK_ID,
    needs: [],
    async run({ clock, log, signal }) {
      const now = (): Date => clock.now();
      const results = await runRetention(db, rules, { now, log, signal, batchSize });
      const failed = results.filter(({ status }) => status === "failed");
      if (failed.length > 0) {
        const tables = failed.map(({ table, code }) => `${table} (${code ?? "unknown"})`);
        throw new Error(`retention failed for ${tables.join(", ")}`);
      }
      const rows = results.reduce((sum, result) => sum + result.rows, 0);
      const more = results.filter(({ status }) => status === "more").length;
      return {
        summary: `deleted ${String(rows)} row(s) past their retention`,
        counts: { rows, more },
      };
    },
  };
}

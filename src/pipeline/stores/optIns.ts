import type { Db } from "../../core/db.js";
import { writeState } from "../../core/stateRows.js";
import type { StateStoreOptions } from "../../core/stateRows.js";
import type { IsoTime } from "../../forge/types.js";
import type { OptInStore, OptInTime } from "../handlers/deps.js";

interface OptInRow {
  readonly opted_in_at: Date;
  readonly at_stated: boolean;
}

const timeOf = (row: OptInRow): OptInTime => ({
  at: row.opted_in_at.toISOString(),
  stated: row.at_stated,
});

/**
 * Opt-in times on Postgres. The first `open` fixes the time and every later
 * one returns it, however many run at once.
 *
 * An opt-in counts only in the mode it was opened in, but `close` ends it in
 * both: a withdrawal seen in shadow mode is just as real, and a live opt-in
 * left standing would let comments from before the next opt-in count.
 *
 * `loop_start` keeps the very first time in each mode and outlives `close`,
 * so nobody gets the working time of a pull request anew with a label.
 */
export class PgOptInStore implements OptInStore {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  async get(threadKey: string): ReturnType<OptInStore["get"]> {
    const shadow = this.options.isShadow(threadKey);
    const result = await this.db.retry("replay-safe", () =>
      // An older worker opens an opt-in without its first time: that opt-in is the first one known.
      this.db.query<OptInRow & { since: Date }>(
        `SELECT o.opted_in_at, o.at_stated, COALESCE(s.started_at, o.opted_in_at) AS since
         FROM opt_in o LEFT JOIN loop_start s USING (thread_key, shadow)
         WHERE thread_key = $1 AND shadow = $2`,
        [threadKey, shadow],
      ),
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return { ...timeOf(row), since: row.since.toISOString() };
  }

  open(threadKey: string, at: IsoTime, byId?: string, stated = false): Promise<OptInTime> {
    return writeState(this.db, this.options, threadKey, "replay-safe", async (tx, shadow) => {
      const result = await tx.query<OptInRow>(
        `WITH opted AS (
           INSERT INTO opt_in (thread_key, shadow, opted_in_at, opted_in_by, at_stated)
           VALUES ($1, $2, $3::timestamptz, $4, $5)
           ON CONFLICT (thread_key, shadow) DO UPDATE SET opted_in_at = opt_in.opted_in_at
           RETURNING opted_in_at, at_stated
         ), first AS (
           INSERT INTO loop_start (thread_key, shadow, started_at)
           SELECT $1, $2, opted_in_at FROM opted ON CONFLICT DO NOTHING
         )
         SELECT opted_in_at, at_stated FROM opted`,
        [threadKey, shadow, at, byId ?? null, stated],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error("opt-in: the row was not returned");
      return timeOf(row);
    });
  }

  async close(threadKey: string): Promise<void> {
    await writeState(this.db, this.options, threadKey, "replay-safe", (tx) =>
      tx.query(`DELETE FROM opt_in WHERE thread_key = $1`, [threadKey]),
    );
  }
}

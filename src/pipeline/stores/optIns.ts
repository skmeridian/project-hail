import type { Db } from "../../core/db.js";
import { writeState } from "../../core/stateRows.js";
import type { JobWriteMode } from "../../core/types.js";
import type { StateStoreOptions } from "../../core/stateRows.js";
import type { IsoTime } from "../../forge/types.js";
import type { OptInStore } from "../handlers/deps.js";

/**
 * Opt-in times on Postgres. The first `open` fixes the time and every later
 * one returns it, however many run at once.
 *
 * An opt-in counts only in the mode it was opened in, but `close` ends it in
 * both: a withdrawal seen in shadow mode is just as real, and a live opt-in
 * left standing would let comments from before the next opt-in count.
 */
export class PgOptInStore implements OptInStore {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  async get(threadKey: string): Promise<{ readonly at: IsoTime } | null> {
    const shadow = await this.options.isShadow(threadKey);
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ opted_in_at: Date }>(
        `SELECT opted_in_at FROM opt_in WHERE thread_key = $1 AND shadow = $2`,
        [threadKey, shadow],
      ),
    );
    const row = result.rows[0];
    return row === undefined ? null : { at: row.opted_in_at.toISOString() };
  }

  open(
    threadKey: string,
    at: IsoTime,
    byId?: string,
    writes?: JobWriteMode,
  ): Promise<{ readonly at: IsoTime }> {
    return writeState(
      this.db,
      this.options,
      threadKey,
      "replay-safe",
      async (tx, shadow) => {
        const result = await tx.query<{ opted_in_at: Date }>(
          `INSERT INTO opt_in (thread_key, shadow, opted_in_at, opted_in_by)
         VALUES ($1, $2, $3::timestamptz, $4)
         ON CONFLICT (thread_key, shadow) DO UPDATE SET opted_in_at = opt_in.opted_in_at
         RETURNING opted_in_at`,
          [threadKey, shadow, at, byId ?? null],
        );
        const row = result.rows[0];
        if (row === undefined) throw new Error("opt-in: the row was not returned");
        return { at: row.opted_in_at.toISOString() };
      },
      writes,
    );
  }

  async close(threadKey: string): Promise<void> {
    await writeState(
      this.db,
      this.options,
      threadKey,
      "replay-safe",
      (tx) => tx.query(`DELETE FROM opt_in WHERE thread_key = $1`, [threadKey]),
      "any",
    );
  }
}

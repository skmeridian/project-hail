import type { Db } from "../../core/db.js";
import { writeState } from "../../core/stateRows.js";
import type { StateStoreOptions } from "../../core/stateRows.js";
import type { LinePlace, MergeLineStore } from "../ordering/mergeLine.js";

/** First key of the advisory lock that serialises joins to one line. */
const LINE_LOCK_SPACE = 4_241_004;

/**
 * The merge line on Postgres. Joins to one line run one at a time, and the
 * time is taken under that lock, so the order of `ready_since` is the order
 * in which the joins committed: whoever joins later sees everyone before.
 */
export class PgMergeLineStore implements MergeLineStore {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  join(threadKey: string, base: string, paths: readonly string[] | null): Promise<LinePlace> {
    return writeState(this.db, this.options, threadKey, "replay-safe", async (tx, shadow) => {
      await tx.query(
        `SELECT pg_advisory_xact_lock($1,
           hashtext(regexp_replace($2::text, '#[0-9]+', '') || ' ' || $3::text))`,
        [LINE_LOCK_SPACE, threadKey, base],
      );
      // `xmax` is zero exactly for a row this statement inserted.
      const row = await tx.query<{ joined: boolean }>(
        `INSERT INTO merge_line AS m (thread_key, shadow, base, paths, ready_since)
         VALUES ($1, $2, $3, $4, clock_timestamp())
         ON CONFLICT (thread_key, shadow) DO UPDATE SET
           base = EXCLUDED.base,
           paths = EXCLUDED.paths,
           ready_since = CASE WHEN m.base = EXCLUDED.base
             THEN m.ready_since ELSE EXCLUDED.ready_since END
         RETURNING (xmax = 0) AS joined`,
        [threadKey, shadow, base, paths],
      );
      const result = await tx.query<{ thread_key: string; paths: string[] | null; ms: number }>(
        `SELECT o.thread_key, o.paths,
           (extract(epoch FROM clock_timestamp() - o.ready_since) * 1000)::float8 AS ms
         FROM merge_line me JOIN merge_line o
           ON o.repo_key = me.repo_key AND o.base = me.base AND o.shadow = me.shadow
          AND (o.ready_since, o.thread_key) < (me.ready_since, me.thread_key)
         WHERE me.thread_key = $1 AND me.shadow = $2
         ORDER BY o.ready_since, o.thread_key`,
        [threadKey, shadow],
      );
      const earlier = result.rows.map((entry) => ({
        threadKey: entry.thread_key,
        paths: entry.paths,
        readyForMs: entry.ms,
      }));
      return { joined: row.rows[0]?.joined === true, earlier };
    });
  }

  leave(threadKey: string): Promise<void> {
    return writeState(this.db, this.options, threadKey, "replay-safe", async (tx, shadow) => {
      await tx.query(`DELETE FROM merge_line WHERE thread_key = $1 AND shadow = $2`, [
        threadKey,
        shadow,
      ]);
    });
  }
}

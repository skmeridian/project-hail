import type { Db, Queryable } from "../../core/db.js";
import { fencedWrite } from "../../core/ownershipFence.js";
import type { FencedStoreOptions } from "../../core/ownershipFence.js";
import { LINE_KEY, MERGE_LINE_EFFECT } from "../ordering/line.js";
import type { Behind, LineEntry, MergeLineStore } from "../ordering/line.js";

/** First key of the advisory lock that serialises changes to the line of one repository. */
const LINE_LOCK_SPACE = 4_241_004;

const repoOf = (key: string): string => `regexp_replace(${key}, '#[0-9]+', '')`;
/** The kind is written out, so that the partial index of migration 155 is used. */
const IN_REPO = `kind = '${MERGE_LINE_EFFECT}' AND ${repoOf("thread_key")} = ${repoOf("$1::text")}`;
/** The place a person gave a pull request, before all others; without one they go by time. */
const rankOf = (key: string): string =>
  `COALESCE((SELECT CASE o.order_kind WHEN 'next' THEN 0 WHEN 'position' THEN o.order_position END
     FROM thread o WHERE o.thread_key = ${key}), 2147483647)`;
const OWN = `thread_key = $1 AND kind = '${MERGE_LINE_EFFECT}' AND key = '${LINE_KEY}'`;

/**
 * The merge line in the effect ledger. Changes to one line run one at a time
 * and the time is taken under that lock, and never before the newest one of
 * the line, also when the clock steps back. So the order of `since` is that in
 * which the joins committed: whoever joins later sees everyone before.
 */
export class PgMergeLineStore implements MergeLineStore {
  constructor(
    private readonly db: Db,
    private readonly options: FencedStoreOptions,
  ) {}

  join(...[threadKey, { base, head, paths }]: Parameters<MergeLineStore["join"]>) {
    return this.locked(threadKey, async (tx): Promise<readonly LineEntry[]> => {
      await tx.query(
        `INSERT INTO effect AS e (thread_key, kind, key, state, detail)
         SELECT $1, '${MERGE_LINE_EFFECT}', '${LINE_KEY}', 'confirmed', jsonb_build_object(
           'base', $2::text, 'head', $3::text, 'paths', $4::jsonb,
           'turn', extract(epoch FROM clock_timestamp()), 'since', GREATEST(
             extract(epoch FROM clock_timestamp()), max((detail->>'since')::numeric) + 0.000001))
         FROM effect WHERE ${IN_REPO} AND detail->>'base' = $2
         ON CONFLICT (thread_key, kind, key) DO UPDATE SET updated_at = now(),
           detail = EXCLUDED.detail || CASE WHEN e.detail->>'base' IS DISTINCT FROM $2 THEN '{}'
             WHEN e.detail ? 'behind' THEN jsonb_build_object('since', e.detail->'since')
             ELSE jsonb_build_object('since', e.detail->'since', 'turn', e.detail->'turn') END`,
        [threadKey, base, head, paths === null ? null : JSON.stringify(paths)],
      );
      const { rows } = await tx.query<LineEntry>(
        `SELECT thread_key AS "threadKey", NULLIF(detail->'paths', 'null') AS paths,
           detail->>'head' AS head, detail ? 'behind' AS waits, detail->>'turn' AS turn,
           ((extract(epoch FROM clock_timestamp()) - (detail->>'turn')::numeric) * 1000)::float8 AS "heldForMs"
         FROM effect
         WHERE ${IN_REPO} AND thread_key <> $1 AND detail->>'base' = $2
           AND (${rankOf("effect.thread_key")}, (detail->>'since')::numeric, thread_key)
             < (SELECT ${rankOf("$1")}, (detail->>'since')::numeric, thread_key FROM effect WHERE ${OWN})
         ORDER BY ${rankOf("effect.thread_key")}, (detail->>'since')::numeric, thread_key`,
        [threadKey, base],
      );
      return rows;
    });
  }

  wait(threadKey: string, { paths, ...behind }: Behind): Promise<boolean> {
    return this.locked(threadKey, async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE effect SET updated_at = now(), detail = detail || jsonb_build_object(
           'behind', $2::text, 'front', $3::int, 'shared', $4::boolean, 'paths', $5::jsonb)
         WHERE ${OWN} AND EXISTS (SELECT 1 FROM effect f
           WHERE f.thread_key = $2 AND f.kind = '${MERGE_LINE_EFFECT}' AND f.key = '${LINE_KEY}'
             AND ${repoOf("f.thread_key")} = ${repoOf("$1::text")}
             AND f.detail->>'base' = effect.detail->>'base')`,
        [
          ...[threadKey, behind.threadKey, behind.number, behind.shared],
          paths === null ? null : JSON.stringify(paths),
        ],
      );
      return rowCount > 0;
    });
  }

  forgetPaths(threadKey: string): Promise<void> {
    return this.locked(threadKey, async (tx) => {
      await tx.query(
        `UPDATE effect SET updated_at = now(), detail = detail || '{"paths": null}' WHERE ${OWN}`,
        [threadKey],
      );
    });
  }

  async notNow(threadKey: string): Promise<boolean> {
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query("SELECT 1 FROM thread WHERE thread_key = $1 AND order_kind = 'not-now'", [
        threadKey,
      ]),
    );
    return rows.length > 0;
  }

  leave(threadKey: string): Promise<boolean> {
    return this.locked(threadKey, async (tx) => {
      const gone = await tx.query<{ placed: boolean }>(
        `DELETE FROM effect WHERE ${OWN} RETURNING detail ? 'since' AS placed`,
        [threadKey],
      );
      return gone.rows[0]?.placed === true;
    });
  }

  drop(...[threadKey, seen, skipped]: Parameters<MergeLineStore["drop"]>): Promise<boolean> {
    return this.locked(threadKey, async (tx) => {
      const { rowCount } = await tx.query(
        `UPDATE effect SET updated_at = now(), detail =
           CASE WHEN $3 THEN jsonb_build_object('skipped', detail->'turn') ELSE '{}' END
         WHERE ${OWN} AND detail->>'turn' = $2`,
        [seen.threadKey, seen.turn, skipped],
      );
      if (rowCount > 0 && skipped) {
        // Only a place is lost. "Not now" stands until a person changes it.
        await tx.query(
          `UPDATE thread SET order_kind = NULL, order_position = NULL, ordered_by = NULL, ordered_at = NULL
           WHERE thread_key = $1 AND order_kind IN ('next', 'position')`,
          [seen.threadKey],
        );
      }
      return rowCount > 0;
    });
  }

  async skipped(threadKey: string): Promise<string | null> {
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query<{ turn: string | null }>(
        `SELECT detail->>'skipped' AS turn FROM effect WHERE ${OWN}`,
        [threadKey],
      ),
    );
    return rows[0]?.turn ?? null;
  }

  async behind(threadKey: string): ReturnType<MergeLineStore["behind"]> {
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query<{ threadKey: string; head: string }>(
        `SELECT thread_key AS "threadKey", detail->>'head' AS head FROM effect
         WHERE kind = '${MERGE_LINE_EFFECT}' AND (detail->>'behind' = $1 OR detail->>'behind' = ANY (
           SELECT unnest(former_keys) FROM thread WHERE thread_key = $1))
         ORDER BY thread_key`,
        [threadKey],
      ),
    );
    return rows;
  }

  private locked<T>(threadKey: string, fn: (tx: Queryable) => Promise<T>): Promise<T> {
    return fencedWrite(this.db, this.options.fence, threadKey, "replay-safe", async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock($1, hashtext(${repoOf("$2::text")}))`, [
        ...[LINE_LOCK_SPACE, threadKey],
      ]);
      return fn(tx);
    });
  }
}

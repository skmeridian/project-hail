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
           'base', $2::text, 'head', $3::text, 'paths', $4::jsonb, 'since', GREATEST(
             extract(epoch FROM clock_timestamp()), max((detail->>'since')::numeric) + 0.000001))
         FROM effect WHERE ${IN_REPO} AND detail->>'base' = $2
         ON CONFLICT (thread_key, kind, key) DO UPDATE SET updated_at = now(),
           detail = EXCLUDED.detail || CASE WHEN e.detail->>'base' = $2
             THEN jsonb_build_object('since', e.detail->'since') ELSE '{}' END`,
        [threadKey, base, head, paths === null ? null : JSON.stringify(paths)],
      );
      const { rows } = await tx.query<{ thread_key: string; paths: string[] | null; ms: number }>(
        `SELECT thread_key, NULLIF(detail->'paths', 'null') AS paths,
           ((extract(epoch FROM clock_timestamp()) - (detail->>'since')::numeric) * 1000)::float8 AS ms
         FROM effect
         WHERE ${IN_REPO} AND thread_key <> $1 AND detail->>'base' = $2
           AND ((detail->>'since')::numeric, thread_key)
             < (SELECT (detail->>'since')::numeric, thread_key FROM effect WHERE ${OWN})
         ORDER BY (detail->>'since')::numeric, thread_key`,
        [threadKey, base],
      );
      return rows.map((row) => ({
        ...{ threadKey: row.thread_key, paths: row.paths, readyForMs: row.ms },
      }));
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

  leave(threadKey: string): Promise<boolean> {
    return this.locked(threadKey, async (tx) => {
      const { rowCount } = await tx.query(`DELETE FROM effect WHERE ${OWN}`, [threadKey]);
      return rowCount > 0;
    });
  }

  async behind(threadKey: string): ReturnType<MergeLineStore["behind"]> {
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query<{ threadKey: string; head: string }>(
        `SELECT thread_key AS "threadKey", detail->>'head' AS head FROM effect
         WHERE ${IN_REPO} AND detail->>'behind' = $1 ORDER BY thread_key`,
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

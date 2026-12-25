import type { Db } from "../../core/db.js";
import { parseRepoCursor } from "./types.js";
import type { PollCursorStore, RepoCursor, StoredCursor } from "./types.js";

const EMPTY: RepoCursor = { version: 1, since: null, baselineAt: null, prs: {} };

/**
 * Polling cursors on Postgres. Requires `migrations/141_poll_cursor.sql`.
 *
 * Invariants:
 * - `save` is one compare-and-set statement: of two hosts that polled the
 *   same repository at once, one write wins and the other returns false.
 * - A write is never replayed after a lost connection: the answer to the
 *   first try is unknown, and a replay would report the caller's own
 *   success as a conflict. The error goes up, and the next poll starts from
 *   whatever is stored, which is safe because deliveries are recorded once.
 * - A row that is not a well-formed cursor reads as an empty one at its own
 *   revision. The next poll is then a first pass and can replace the row,
 *   where answering "no row" would make every later save fail.
 */
export class PgPollCursorStore implements PollCursorStore {
  constructor(private readonly db: Db) {}

  async load(repoKey: string): Promise<StoredCursor | null> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ cursor: unknown; revision: string }>(
        `SELECT cursor, revision::text AS revision FROM poll_cursor WHERE repo_key = $1`,
        [repoKey],
      ),
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return { cursor: parseRepoCursor(row.cursor) ?? EMPTY, revision: Number(row.revision) };
  }

  async save(
    repoKey: string,
    cursor: RepoCursor,
    expectedRevision: number | null,
  ): Promise<boolean> {
    const json = JSON.stringify(cursor);
    const result =
      expectedRevision === null
        ? await this.db.query(
            `INSERT INTO poll_cursor (repo_key, cursor, revision) VALUES ($1, $2::jsonb, 1)
             ON CONFLICT (repo_key) DO NOTHING`,
            [repoKey, json],
          )
        : await this.db.query(
            `UPDATE poll_cursor
                SET cursor = $2::jsonb, revision = revision + 1, updated_at = now()
              WHERE repo_key = $1 AND revision = $3`,
            [repoKey, json, expectedRevision],
          );
    return result.rowCount === 1;
  }
}

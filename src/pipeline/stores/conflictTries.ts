import type { Db } from "../../core/db.js";
import { writeState } from "../../core/stateRows.js";
import type { StateStoreOptions } from "../../core/stateRows.js";
import { TransientError } from "../../core/types.js";
import type { ConflictFile } from "../handlers/deps.js";
import type { ConflictTries, RecordedTry } from "../limits/conflictTries.js";

interface TryRow {
  readonly files: readonly ConflictFile[];
  readonly extension: string | null;
  readonly settled: boolean;
  readonly returned: boolean;
  readonly headSha: string;
  readonly baseSha: string;
}

/**
 * Conflict resolutions on Postgres: one row per attempt.
 *
 * Invariants:
 * - `started` writes one row for all files of the attempt, so a crash counts
 *   all of them or none. It is not replayed after a connection loss of
 *   unknown outcome; the caller's job is retried and may count once more.
 * - An attempt is recorded only on the count its answer was given for, and a
 *   grant is used up by one attempt: writes to a thread run one at a time.
 * - `settled` touches only the newest attempt at exactly this head and base,
 *   and a made head settles one attempt, however often it is reported.
 * - `returned` touches only the attempt it names, never a settled one. Should
 *   the numbers have moved since, nothing matches and the attempt stays counted.
 */
export class PgConflictTries implements ConflictTries {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  async list(threadKey: string): Promise<readonly RecordedTry[]> {
    const shadow = await this.options.isShadow(threadKey);
    const { rows } = await this.db.retry("replay-safe", () =>
      this.db.query<TryRow>(
        `SELECT files, extension, head AS "headSha", base AS "baseSha",
                made_head IS NOT NULL AS settled, returned_at IS NOT NULL AS returned
         FROM conflict_try
         WHERE thread_key = $1 AND shadow = $2 ORDER BY id`,
        [threadKey, shadow],
      ),
    );
    return rows;
  }

  async started(attempt: Parameters<ConflictTries["started"]>[0]): Promise<void> {
    const { threadKey, headSha, baseSha, files, conflictTry } = attempt;
    if (files.length === 0) throw new Error("a conflict attempt must name its files");
    const recorded = await writeState(
      this.db,
      this.options,
      threadKey,
      "no-replay",
      async (tx, shadow) => {
        const { rows } = await tx.query<{ id: string }>(
          `INSERT INTO conflict_try (thread_key, shadow, head, base, files, extension)
           SELECT $1, $2, $3, $4, $5::jsonb, $6
           WHERE (SELECT count(*) FROM conflict_try WHERE thread_key = $1 AND shadow = $2) = $7::int - 1
           RETURNING id`,
          [
            ...[threadKey, shadow, headSha, baseSha],
            ...[JSON.stringify(files), conflictTry.extension, conflictTry.ordinal],
          ],
        );
        return rows.length === 1;
      },
    );
    if (!recorded) throw new TransientError("another conflict attempt was recorded meanwhile");
  }

  async settled(merge: Parameters<ConflictTries["settled"]>[0]): Promise<void> {
    const { threadKey, headSha, baseSha, madeHead } = merge;
    await writeState(this.db, this.options, threadKey, "replay-safe", async (tx, shadow) => {
      await tx.query(
        `UPDATE conflict_try SET made_head = $5, settled_at = now()
         WHERE made_head IS NULL
           AND id = (SELECT max(id) FROM conflict_try
                     WHERE thread_key = $1 AND shadow = $2 AND head = $3 AND base = $4
                       AND returned_at IS NULL)
           AND NOT EXISTS (SELECT 1 FROM conflict_try
                           WHERE thread_key = $1 AND shadow = $2 AND made_head = $5)`,
        [threadKey, shadow, headSha, baseSha, madeHead],
      );
    });
  }

  async returned(merge: Parameters<ConflictTries["returned"]>[0]): Promise<void> {
    const { threadKey, headSha, baseSha, conflictTry } = merge;
    await writeState(this.db, this.options, threadKey, "replay-safe", async (tx, shadow) => {
      await tx.query(
        `UPDATE conflict_try SET returned_at = now()
         WHERE made_head IS NULL AND returned_at IS NULL AND head = $3 AND base = $4
           AND id = (SELECT id FROM conflict_try WHERE thread_key = $1 AND shadow = $2
                     ORDER BY id OFFSET $5::int - 1 LIMIT 1)`,
        [threadKey, shadow, headSha, baseSha, conflictTry.ordinal],
      );
    });
  }
}

import { randomUUID } from "node:crypto";

import type { Db } from "../../core/db.js";
import { writeState } from "../../core/stateRows.js";
import type { JobWriteMode } from "../../core/types.js";
import type { StateStoreOptions } from "../../core/stateRows.js";
import type { LimitGrant, LimitGrantStore } from "../handlers/deps.js";

/** What a grant was spent on. */
export interface GrantUseRecord {
  /** The limit it raised, under the loop governor's own name. */
  readonly limit: string;
  /** By how much. A positive whole number. */
  readonly amount: number;
  /** Length of the thread's review history when it was spent. */
  readonly historyLength: number;
}

/** A grant as stored. `use` is null while it is unspent. */
export interface StoredLimitGrant extends LimitGrant {
  readonly grantedAt: Date;
  readonly use: GrantUseRecord | null;
}

/** {@link LimitGrantStore} plus what the loop governor reads and spends. */
export interface LimitGrantLog extends LimitGrantStore {
  /** The thread's grants in the current mode, oldest first. */
  list(threadKey: string): Promise<StoredLimitGrant[]>;
  /**
   * Spends a grant. Compare-and-set: it applies only while the grant is
   * unspent, so exactly one call ever gets true. False for a grant that is
   * spent or unknown, also when the same record is offered again by a later
   * call; a caller that is retried reads {@link list} first.
   */
  use(threadKey: string, commentId: string, record: GrantUseRecord): Promise<boolean>;
}

interface GrantRow {
  readonly thread_key: string;
  readonly comment_id: string;
  readonly head: string;
  readonly granted_by_id: string;
  readonly granted_by_login: string;
  readonly granted_at: Date;
  readonly used_limit: string | null;
  readonly used_amount: number | null;
  readonly used_history: number | null;
}

function toUse(row: GrantRow): GrantUseRecord | null {
  const { used_limit: limit, used_amount: amount, used_history: historyLength } = row;
  if (limit === null || amount === null || historyLength === null) return null;
  return { limit, amount, historyLength };
}

/** Limit grants on Postgres: one per comment, and exactly one caller is told it recorded it. */
export class PgLimitGrantStore implements LimitGrantLog {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  grant(grant: LimitGrant, writes?: JobWriteMode): Promise<boolean> {
    const writeId = randomUUID();
    return writeState(
      this.db,
      this.options,
      grant.threadKey,
      "replay-safe",
      async (tx, shadow) => {
        await tx.query(
          `INSERT INTO limit_grant
           (thread_key, shadow, comment_id, head, granted_by_id, granted_by_login, write_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (thread_key, shadow, comment_id) DO NOTHING`,
          [
            grant.threadKey,
            shadow,
            grant.commentId,
            grant.head,
            grant.grantedBy.id,
            grant.grantedBy.login,
            writeId,
          ],
        );
        // Asked by write id, so a replay after a lost answer still reports its own row as new.
        const own = await tx.query(
          `SELECT 1 FROM limit_grant
         WHERE thread_key = $1 AND shadow = $2 AND comment_id = $3 AND write_id = $4`,
          [grant.threadKey, shadow, grant.commentId, writeId],
        );
        return own.rowCount > 0;
      },
      writes,
    );
  }

  async list(threadKey: string): Promise<StoredLimitGrant[]> {
    const shadow = await this.options.isShadow(threadKey);
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<GrantRow>(
        `SELECT thread_key, comment_id, head, granted_by_id, granted_by_login, granted_at,
                used_limit, used_amount, used_history
         FROM limit_grant WHERE thread_key = $1 AND shadow = $2 ORDER BY granted_at, comment_id`,
        [threadKey, shadow],
      ),
    );
    return result.rows.map((row) => ({
      threadKey: row.thread_key,
      commentId: row.comment_id,
      head: row.head,
      grantedBy: { id: row.granted_by_id, login: row.granted_by_login },
      grantedAt: row.granted_at,
      use: toUse(row),
    }));
  }

  use(threadKey: string, commentId: string, record: GrantUseRecord): Promise<boolean> {
    const writeId = randomUUID();
    return writeState(this.db, this.options, threadKey, "replay-safe", async (tx, shadow) => {
      // Matching its own write id lets a replay after a lost answer report what it did.
      const result = await tx.query(
        `UPDATE limit_grant
         SET used_limit = $4, used_amount = $5, used_history = $6,
             used_at = COALESCE(used_at, now()), use_write_id = $7
         WHERE thread_key = $1 AND shadow = $2 AND comment_id = $3
           AND (use_write_id IS NULL OR use_write_id = $7)`,
        [threadKey, shadow, commentId, record.limit, record.amount, record.historyLength, writeId],
      );
      return result.rowCount > 0;
    });
  }
}

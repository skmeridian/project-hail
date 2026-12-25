import { randomUUID } from "node:crypto";

import type { Db } from "../../core/db.js";
import { writeState } from "../../core/stateRows.js";
import type { StateStoreOptions } from "../../core/stateRows.js";
import type { LimitGrant, LimitGrantStore } from "../handlers/deps.js";

/** A grant as stored. */
export interface StoredLimitGrant extends LimitGrant {
  readonly grantedAt: Date;
}

/** {@link LimitGrantStore} plus the read the loop governor's facts are built from. */
export interface LimitGrantLog extends LimitGrantStore {
  /** The thread's grants in the current mode, oldest first. */
  list(threadKey: string): Promise<StoredLimitGrant[]>;
}

interface GrantRow {
  readonly thread_key: string;
  readonly comment_id: string;
  readonly head: string;
  readonly granted_by_id: string;
  readonly granted_by_login: string;
  readonly granted_at: Date;
}

/** Limit grants on Postgres: one per comment, and exactly one caller is told it recorded it. */
export class PgLimitGrantStore implements LimitGrantLog {
  constructor(
    private readonly db: Db,
    private readonly options: StateStoreOptions,
  ) {}

  grant(grant: LimitGrant): Promise<boolean> {
    const writeId = randomUUID();
    return writeState(this.db, this.options, grant.threadKey, "replay-safe", async (tx, shadow) => {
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
    });
  }

  async list(threadKey: string): Promise<StoredLimitGrant[]> {
    const shadow = this.options.isShadow(threadKey);
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<GrantRow>(
        `SELECT thread_key, comment_id, head, granted_by_id, granted_by_login, granted_at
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
    }));
  }
}

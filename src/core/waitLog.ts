import type { Db } from "./db.js";

/** A stretch of time in which a thread was parked. */
export interface Pause {
  readonly from: Date;
  /** When the wait ended. For a wait that is still open: when it will, at the latest. */
  readonly to: Date;
}

/** Reads when a thread was parked. */
export interface WaitLog {
  /** Every wait of the thread, ended or still open. They may overlap. */
  pauses(threadKey: string): Promise<Pause[]>;
}

/**
 * The waits of a thread on Postgres: `wait_log` holds those that ended, and a
 * database trigger fills it whenever a wait is removed.
 *
 * Invariant: an open wait is never read as endless. A row without an expiry
 * (written before every wait had one) counts up to now.
 */
export class PgWaitLog implements WaitLog {
  constructor(private readonly db: Db) {}

  async pauses(threadKey: string): Promise<Pause[]> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ readonly from_at: Date; readonly to_at: Date }>(
        `SELECT started_at AS from_at, ended_at AS to_at FROM wait_log WHERE thread_key = $1
         UNION ALL
         SELECT created_at, COALESCE(expires_at, now()) FROM thread_wait WHERE thread_key = $1
         ORDER BY from_at, to_at`,
        [threadKey],
      ),
    );
    return result.rows.map((row) => ({ from: row.from_at, to: row.to_at }));
  }
}

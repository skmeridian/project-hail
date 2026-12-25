import type { Db } from "./db.js";

/** A stretch of time in which a job of a thread was running. */
export interface WorkSpan {
  readonly from: Date;
  /** Null: the job is still running. */
  readonly to: Date | null;
}

/** Reads when the jobs of a thread were running. */
export interface WorkLog {
  /** Every stretch, the one of a job that is running now included. One thread runs one job at a time. */
  spans(threadKey: string): Promise<WorkSpan[]>;
}

/**
 * The running time of a thread's jobs on Postgres: `work_log` holds the
 * stretches that ended, and a database trigger fills it whenever a claim ends.
 *
 * Invariant: only claimed time is reported. A job that is queued, delayed or
 * held back, and a thread that is parked, add nothing.
 */
export class PgWorkLog implements WorkLog {
  constructor(private readonly db: Db) {}

  async spans(threadKey: string): Promise<WorkSpan[]> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ readonly from_at: Date; readonly to_at: Date | null }>(
        `SELECT started_at AS from_at, ended_at AS to_at FROM work_log WHERE thread_key = $1
         UNION ALL
         SELECT claimed_at, NULL FROM job
         WHERE thread_key = $1 AND state = 'claimed' AND claimed_at IS NOT NULL
         ORDER BY from_at`,
        [threadKey],
      ),
    );
    return result.rows.map((row) => ({ from: row.from_at, to: row.to_at }));
  }
}

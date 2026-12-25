import type { Db } from "./db.js";
import type { HoldActor, HoldRecord, HoldStore } from "./types.js";

const COLUMNS = `thread_key, id, reason, placed_by_id, placed_by_login, placed_at,
  lifted_by_id, lifted_by_login, lifted_at`;

interface HoldRow {
  readonly thread_key: string;
  readonly id: string;
  readonly reason: string;
  readonly placed_by_id: string;
  readonly placed_by_login: string;
  readonly placed_at: Date;
  readonly lifted_by_id: string | null;
  readonly lifted_by_login: string | null;
  readonly lifted_at: Date | null;
}

function toRecord(row: HoldRow): HoldRecord {
  return {
    threadKey: row.thread_key,
    id: row.id,
    reason: row.reason,
    placedBy: { id: row.placed_by_id, login: row.placed_by_login },
    placedAt: row.placed_at,
    liftedBy:
      row.lifted_by_id === null ? null : { id: row.lifted_by_id, login: row.lifted_by_login ?? "" },
    liftedAt: row.lifted_at,
  };
}

/** Longest reason text stored for a hold. */
export const MAX_HOLD_REASON_CHARS = 1_000;

/**
 * Merge holds on Postgres. A hold is placed once and lifted once; neither
 * write can be undone by a repeat, and rows are never deleted here. A read
 * that fails throws: the gate must treat a thread whose holds cannot be read
 * as held, and an empty list would say the opposite.
 */
export class PgHoldStore implements HoldStore {
  constructor(private readonly db: Db) {}

  /** A repeat returns the stored record unchanged; it never re-opens a lifted hold. */
  async place(threadKey: string, id: string, reason: string, by: HoldActor): Promise<HoldRecord> {
    const bounded =
      reason.length <= MAX_HOLD_REASON_CHARS
        ? reason
        : `${reason.slice(0, MAX_HOLD_REASON_CHARS - 1)}…`;
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<HoldRow>(
        `WITH placed AS (
           INSERT INTO hold (thread_key, id, reason, placed_by_id, placed_by_login)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (thread_key, id) DO NOTHING
           RETURNING ${COLUMNS}
         )
         SELECT ${COLUMNS} FROM placed
         UNION ALL
         SELECT ${COLUMNS} FROM hold WHERE thread_key = $1 AND id = $2
         LIMIT 1`,
        [threadKey, id, bounded, by.id, by.login],
      ),
    );
    const row = result.rows[0] ?? (await this.read(threadKey, id));
    if (row === undefined) throw new Error("hold: the record could not be read back");
    return toRecord(row);
  }

  /** The first lifter is kept. A replay after it applied reports true only for the same lifter. */
  async lift(threadKey: string, id: string, by: HoldActor): Promise<boolean> {
    return this.db.retry("replay-safe", async (attempt) => {
      const result = await this.db.query(
        `UPDATE hold SET lifted_by_id = $3, lifted_by_login = $4, lifted_at = now()
         WHERE thread_key = $1 AND id = $2 AND lifted_at IS NULL`,
        [threadKey, id, by.id, by.login],
      );
      if (result.rowCount > 0) return true;
      if (attempt === 1) return false;
      return (await this.read(threadKey, id))?.lifted_by_id === by.id;
    });
  }

  async active(threadKey: string): Promise<HoldRecord[]> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<HoldRow>(
        `SELECT ${COLUMNS} FROM hold WHERE thread_key = $1 AND lifted_at IS NULL
         ORDER BY placed_at, id`,
        [threadKey],
      ),
    );
    return result.rows.map(toRecord);
  }

  async history(threadKey: string): Promise<HoldRecord[]> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<HoldRow>(
        `SELECT ${COLUMNS} FROM hold WHERE thread_key = $1 ORDER BY placed_at, id`,
        [threadKey],
      ),
    );
    return result.rows.map(toRecord);
  }

  private async read(threadKey: string, id: string): Promise<HoldRow | undefined> {
    const result = await this.db.query<HoldRow>(
      `SELECT ${COLUMNS} FROM hold WHERE thread_key = $1 AND id = $2`,
      [threadKey, id],
    );
    return result.rows[0];
  }
}

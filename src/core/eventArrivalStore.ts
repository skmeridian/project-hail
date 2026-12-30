import type { Db } from "./db.js";

export interface EventArrivalRecord {
  readonly forgeId: string;
  readonly lookedAt: Date;
  readonly state: "ok" | "failing" | "lost" | "quiet" | "unread";
  readonly failed: number;
  readonly lost: number;
  readonly newestGoodAt: Date | null;
}

export interface EventArrivalStore {
  get(forgeId: string): Promise<EventArrivalRecord | null>;
  write(record: EventArrivalRecord): Promise<void>;
  /** The code host could not be asked. */
  unread(forgeId: string, lookedAt: Date): Promise<void>;
}

/** The newest judgement per code host. The time of the last good event stays until a newer one. */
export class PgEventArrivalStore implements EventArrivalStore {
  constructor(private readonly db: Pick<Db, "query">) {}

  async get(forgeId: string): Promise<EventArrivalRecord | null> {
    const { rows } = await this.db.query<{
      forge_id: string;
      looked_at: Date;
      state: EventArrivalRecord["state"];
      failed: number;
      lost: number;
      newest_good_at: Date | null;
    }>(
      `SELECT forge_id, looked_at, state, failed, lost, newest_good_at
         FROM event_arrival WHERE forge_id = $1`,
      [forgeId],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          forgeId: row.forge_id,
          lookedAt: row.looked_at,
          state: row.state,
          failed: row.failed,
          lost: row.lost,
          newestGoodAt: row.newest_good_at,
        };
  }

  async write(record: EventArrivalRecord): Promise<void> {
    await this.db.query(
      `INSERT INTO event_arrival (forge_id, looked_at, state, failed, lost, newest_good_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (forge_id) DO UPDATE SET looked_at = EXCLUDED.looked_at,
         state = EXCLUDED.state, failed = EXCLUDED.failed, lost = EXCLUDED.lost,
         newest_good_at = COALESCE(EXCLUDED.newest_good_at, event_arrival.newest_good_at)
         WHERE event_arrival.looked_at <= EXCLUDED.looked_at`,
      [
        record.forgeId,
        record.lookedAt,
        record.state,
        record.failed,
        record.lost,
        record.newestGoodAt,
      ],
    );
  }

  async unread(forgeId: string, lookedAt: Date): Promise<void> {
    await this.db.query(
      `INSERT INTO event_arrival (forge_id, looked_at, state, failed, lost, newest_good_at)
       VALUES ($1, $2, 'unread', 0, 0, NULL)
       ON CONFLICT (forge_id) DO UPDATE SET looked_at = EXCLUDED.looked_at,
         state = 'unread', failed = 0, lost = 0
         WHERE event_arrival.looked_at <= EXCLUDED.looked_at`,
      [forgeId, lookedAt],
    );
  }
}

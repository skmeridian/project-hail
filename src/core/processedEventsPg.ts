/**
 * The Postgres store of processed object versions. Requires
 * `migrations/140_processed_event.sql` and `142_processed_event_thread.sql`.
 *
 * Invariants protected here: one row per `(forge, repository, object, edit
 * version)` (primary key); `record` is a single INSERT that does nothing on
 * conflict, so any number of hosts can record the same key at once and
 * exactly one learns that it was first; the first delivery and time are
 * never overwritten. `within` gives the same store on a transaction, so a
 * record made during ingest commits only together with the job it stands for
 * (a concurrent `record` of the same key waits for that outcome).
 */
import type { ProcessedEventKey, ProcessedEventStore } from "./types.js";

/**
 * The one database capability this store needs. The database boundary
 * (`Db`), one of its transactions and a driver pool all satisfy it.
 */
export interface ProcessedEventDb {
  query(text: string, values: (string | Date | null)[]): Promise<{ rows: unknown[] }>;
}

function values(key: ProcessedEventKey): string[] {
  return [key.forgeId, key.repo, key.objectId, key.editVersion];
}

/** Builds the store over a database connection. */
export function createProcessedEventStore(db: ProcessedEventDb): ProcessedEventStore {
  return {
    async has(key: ProcessedEventKey): Promise<boolean> {
      const result = await db.query(
        `SELECT 1 FROM processed_event
          WHERE forge_id = $1 AND repo = $2 AND object_id = $3 AND edit_version = $4`,
        values(key),
      );
      return result.rows.length > 0;
    },

    async record(key, deliveryId, at, threadKey): Promise<boolean> {
      const result = await db.query(
        `INSERT INTO processed_event
           (forge_id, repo, object_id, edit_version, first_delivery_id, recorded_at, thread_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (forge_id, repo, object_id, edit_version) DO NOTHING
         RETURNING 1`,
        [...values(key), deliveryId, at, threadKey],
      );
      return result.rows.length > 0;
    },

    within(tx): ProcessedEventStore {
      return createProcessedEventStore(tx);
    },
  };
}

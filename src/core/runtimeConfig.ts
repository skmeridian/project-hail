import type { Db } from "./db.js";
import type { JsonValue, RuntimeConfigAudit, RuntimeConfigStore } from "./types.js";

interface AuditRow {
  readonly key: string;
  readonly actor: string;
  readonly at: Date;
  readonly old_value: JsonValue | null;
  readonly new_value: JsonValue | null;
}

/**
 * Runtime configuration on Postgres. The value and its audit row are written
 * in one transaction, so there is no change without a record of who made it.
 * These writes are not replayed after a connection loss of unknown outcome:
 * a replay would add a second, misleading audit row.
 *
 * A key is "unset" when it has no row. Setting a key to JSON `null` is
 * therefore the same as clearing it, and is stored that way.
 */
export class PgRuntimeConfigStore implements RuntimeConfigStore {
  constructor(private readonly db: Db) {}

  async get(key: string): Promise<JsonValue | null> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ value: JsonValue }>(`SELECT value FROM runtime_config WHERE key = $1`, [key]),
    );
    return result.rows[0]?.value ?? null;
  }

  async getAll(): Promise<Readonly<Record<string, JsonValue>>> {
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<{ key: string; value: JsonValue }>(
        `SELECT key, value FROM runtime_config ORDER BY key`,
      ),
    );
    const all: Record<string, JsonValue> = {};
    for (const row of result.rows) all[row.key] = row.value;
    return all;
  }

  async set(key: string, value: JsonValue, actor: string): Promise<void> {
    if (value === null) {
      await this.clear(key, actor);
      return;
    }
    if (key === "") throw new Error("a runtime configuration key must not be empty");
    const json = JSON.stringify(value);
    await this.db.retry("no-replay", () =>
      this.db.transaction(async (tx) => {
        // Serialise writers of one key so the audit trail's old values chain correctly.
        await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);
        const before = await tx.query<{ value: JsonValue }>(
          `SELECT value FROM runtime_config WHERE key = $1`,
          [key],
        );
        await tx.query(
          `INSERT INTO runtime_config (key, value) VALUES ($1, $2::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
          [key, json],
        );
        const old = before.rows[0];
        await tx.query(
          `INSERT INTO runtime_config_audit (key, actor, old_value, new_value)
           VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
          [key, actor, old === undefined ? null : JSON.stringify(old.value), json],
        );
      }),
    );
  }

  clear(key: string, actor: string): Promise<boolean> {
    return this.db.retry("no-replay", () =>
      this.db.transaction(async (tx) => {
        await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);
        const removed = await tx.query<{ value: JsonValue }>(
          `DELETE FROM runtime_config WHERE key = $1 RETURNING value`,
          [key],
        );
        const old = removed.rows[0];
        if (old === undefined) return false;
        await tx.query(
          `INSERT INTO runtime_config_audit (key, actor, old_value, new_value)
           VALUES ($1, $2, $3::jsonb, NULL)`,
          [key, actor, JSON.stringify(old.value)],
        );
        return true;
      }),
    );
  }

  async audit(key?: string, limit = 100): Promise<RuntimeConfigAudit[]> {
    const bounded = Math.min(1_000, Math.max(1, Math.floor(limit)));
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<AuditRow>(
        `SELECT key, actor, at, old_value, new_value FROM runtime_config_audit
         WHERE ($1::text IS NULL OR key = $1::text)
         ORDER BY id DESC
         LIMIT $2`,
        [key ?? null, bounded],
      ),
    );
    return result.rows.map((row) => ({
      key: row.key,
      actor: row.actor,
      at: row.at,
      oldValue: row.old_value,
      newValue: row.new_value,
    }));
  }
}

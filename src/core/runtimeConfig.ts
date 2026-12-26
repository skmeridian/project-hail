import type { Db, Queryable } from "./db.js";
import type { JsonValue, RuntimeConfigAudit, RuntimeConfigStore } from "./types.js";

interface AuditRow {
  readonly key: string;
  readonly actor: string;
  readonly at: Date;
  readonly old_value: JsonValue | null;
  readonly new_value: JsonValue | null;
}

/** What the keys of {@link REPO_AGREEMENT_PREFIX} start with: which repository a configured name stands for. */
export const REPO_AGREEMENT_PREFIX = "repository.id:";

/** Refuses a key that has rules of its own, which a plain write would go around. */
function assertPlainKey(key: string): void {
  if (key.startsWith(REPO_AGREEMENT_PREFIX)) {
    throw new Error(
      `${REPO_AGREEMENT_PREFIX}* keys are not settings: only "hail repo confirm" changes which repository a name stands for`,
    );
  }
}

/**
 * Reads a key for changing it in the transaction `tx`; null when it is
 * unset. Writers of one key take turns until their transaction ends, so the
 * old values in the audit trail chain correctly.
 */
export async function lockRuntimeKey(tx: Queryable, key: string): Promise<JsonValue | null> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [key]);
  const row = await tx.query<{ value: JsonValue }>(
    `SELECT value FROM runtime_config WHERE key = $1`,
    [key],
  );
  return row.rows[0]?.value ?? null;
}

/**
 * Stores a key, or removes it for null, with its audit row. `old` is what
 * {@link lockRuntimeKey} returned in the same transaction. Removing a key
 * that is not set writes nothing.
 */
export async function writeRuntimeKey(
  tx: Queryable,
  key: string,
  old: JsonValue | null,
  value: JsonValue | null,
  actor: string,
): Promise<void> {
  if (value === null && old === null) return;
  const json = value === null ? null : JSON.stringify(value);
  if (json === null) await tx.query(`DELETE FROM runtime_config WHERE key = $1`, [key]);
  else {
    await tx.query(
      `INSERT INTO runtime_config (key, value) VALUES ($1, $2::jsonb)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, json],
    );
  }
  await tx.query(
    `INSERT INTO runtime_config_audit (key, actor, old_value, new_value)
     VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
    [key, actor, old === null ? null : JSON.stringify(old), json],
  );
}

/**
 * Runtime configuration on Postgres. The value and its audit row are written
 * in one transaction, so there is no change without a record of who made it.
 * These writes are not replayed after a connection loss of unknown outcome:
 * a replay would add a second, misleading audit row.
 *
 * A key is "unset" when it has no row. Setting a key to JSON `null` is
 * therefore the same as clearing it, and is stored that way.
 *
 * `set` and `clear` refuse the keys of {@link REPO_AGREEMENT_PREFIX}: which
 * repository a name stands for is an operator's agreement, and
 * `src/core/repoAgreements.ts` is the only place that changes it.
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
    if (key === "") throw new Error("a runtime configuration key must not be empty");
    assertPlainKey(key);
    await this.change(key, value, actor);
  }

  async clear(key: string, actor: string): Promise<boolean> {
    assertPlainKey(key);
    return (await this.change(key, null, actor)) !== null;
  }

  private change(key: string, value: JsonValue | null, actor: string): Promise<JsonValue | null> {
    return this.db.retry("no-replay", () =>
      this.db.transaction(async (tx) => {
        const old = await lockRuntimeKey(tx, key);
        await writeRuntimeKey(tx, key, old, value, actor);
        return old;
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

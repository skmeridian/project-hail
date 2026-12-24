import type { JsonValue } from "../core/types.js";

import type { AuditEntry, AuditFilter, AuditRow, AuditStore } from "./audit.js";
import type { CounterStore } from "./rateLimit.js";
import type { Role } from "./types.js";

/**
 * The slice of a Postgres client these stores need. A `pg` pool or client
 * fits. Every statement here is a single statement with bound parameters.
 */
export interface Queryable {
  query(
    text: string,
    values: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

interface AuditDbRow {
  id: string;
  at: Date;
  actor: string;
  actor_kind: AuditRow["actorKind"];
  role: Role | null;
  action: string;
  outcome: AuditRow["outcome"];
  reason: string | null;
  forge_id: string | null;
  repo: string | null;
  pr: number | null;
  thread_key: string | null;
  old_value: JsonValue | null;
  new_value: JsonValue | null;
  detail: JsonValue | null;
}

function json(value: JsonValue | null | undefined): string | null {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

function clampLimit(limit: number | undefined, fallback: number, max: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(limit)));
}

/**
 * The audit trail in Postgres (table `audit`). The table refuses UPDATE,
 * TRUNCATE and ordinary DELETE through a trigger, so the append-only rule
 * holds even for code that bypasses this class.
 */
export class PgAuditStore implements AuditStore {
  constructor(private readonly db: Queryable) {}

  async append(entry: AuditEntry): Promise<void> {
    await this.db.query(
      `INSERT INTO audit
         (actor, actor_kind, role, action, outcome, reason, forge_id, repo, pr, thread_key,
          old_value, new_value, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13::jsonb)`,
      [
        entry.actor,
        entry.actorKind,
        entry.role ?? null,
        entry.action,
        entry.outcome,
        entry.reason ?? null,
        entry.repo?.forgeId ?? null,
        entry.repo?.slug ?? null,
        entry.pr ?? null,
        entry.threadKey ?? null,
        json(entry.oldValue),
        json(entry.newValue),
        json(entry.detail),
      ],
    );
  }

  async list(filter: AuditFilter = {}): Promise<AuditRow[]> {
    const result = await this.db.query(
      `SELECT id::text AS id, at, actor, actor_kind, role, action, outcome, reason, forge_id,
              repo, pr, thread_key, old_value, new_value, detail
         FROM audit
        WHERE ($1::text IS NULL OR thread_key = $1)
          AND ($2::text IS NULL OR actor = $2)
          AND ($3::text IS NULL OR outcome = $3)
        ORDER BY id DESC
        LIMIT $4`,
      [
        filter.threadKey ?? null,
        filter.actor ?? null,
        filter.outcome ?? null,
        clampLimit(filter.limit, 100, 1000),
      ],
    );
    return (result.rows as unknown as AuditDbRow[]).map((row) => ({
      id: row.id,
      at: row.at,
      actor: row.actor,
      actorKind: row.actor_kind,
      role: row.role,
      action: row.action,
      outcome: row.outcome,
      reason: row.reason,
      repo:
        row.forge_id !== null && row.repo !== null
          ? { forgeId: row.forge_id, slug: row.repo }
          : null,
      pr: row.pr,
      threadKey: row.thread_key,
      oldValue: row.old_value,
      newValue: row.new_value,
      detail: row.detail,
    }));
  }

  /**
   * The retention prune. One statement that lifts the append-only trigger
   * through a transaction-local setting: run on a pool or an autocommit
   * client, the setting ends with the statement, so no other statement or
   * session can delete audit rows. Do not call it inside a wider transaction.
   */
  async prune(olderThan: Date, limit: number): Promise<number> {
    const result = await this.db.query(
      `DELETE FROM audit
        USING (SELECT set_config('hail.audit_prune', 'on', true) AS flag) AS prune
        WHERE prune.flag = 'on'
          AND audit.id IN (SELECT id FROM audit WHERE at < $1 ORDER BY id LIMIT $2)`,
      [olderThan, clampLimit(limit, 1000, 10_000)],
    );
    return result.rowCount ?? 0;
  }
}

/** Command rate-limit counters in Postgres (table `authz_counter`). */
export class PgCounterStore implements CounterStore {
  constructor(private readonly db: Queryable) {}

  /** One upsert, so concurrent workers each get a distinct count. */
  async increment(key: string, windowStart: Date, expiresAt: Date): Promise<number> {
    const result = await this.db.query(
      `INSERT INTO authz_counter (key, window_start, count, expires_at)
       VALUES ($1, $2, 1, $3)
       ON CONFLICT (key, window_start) DO UPDATE SET count = authz_counter.count + 1
       RETURNING count`,
      [key, windowStart, expiresAt],
    );
    const count = result.rows[0]?.["count"];
    if (typeof count !== "number") throw new Error("authz_counter upsert returned no count");
    return count;
  }

  async prune(now: Date, limit: number): Promise<number> {
    const result = await this.db.query(
      `DELETE FROM authz_counter
        WHERE (key, window_start) IN
              (SELECT key, window_start FROM authz_counter WHERE expires_at < $1 LIMIT $2)`,
      [now, clampLimit(limit, 1000, 10_000)],
    );
    return result.rowCount ?? 0;
  }
}

import type { JsonValue } from "../core/types.js";

import type { AuditEntry, AuditFilter, AuditRow, AuditStore } from "./audit.js";
import { decideSpend, windowStart } from "./rateLimit.js";
import type { CommandSpendStore, RateDecision, SpendRequest } from "./rateLimit.js";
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

/**
 * A database that can run several statements as one transaction: the
 * callback gets a connection bound to it, which commits when the callback
 * resolves and rolls back when it throws.
 */
export interface TransactionalDb extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
}

interface AuditDbRow {
  id: string;
  at: Date;
  actor: string;
  actor_id: string | null;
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
         (actor, actor_id, actor_kind, role, action, outcome, reason, forge_id, repo, pr,
          thread_key, old_value, new_value, detail)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb)`,
      [
        entry.actor,
        entry.actorId ?? null,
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
      `SELECT id::text AS id, at, actor, actor_id, actor_kind, role, action, outcome, reason, forge_id,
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
      actorId: row.actor_id,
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

/** Advisory-lock classes: one keyspace per kind of key, so an account never collides with a pull request. */
const LOCK_ACTOR = 7101;
const LOCK_PR = 7102;

/**
 * Command spend records in Postgres (table `authz_command_spend`, `migrations/131_authz_account_ids.sql`).
 *
 * Each spend is one transaction that first takes an advisory lock on the
 * account and then on the pull request, so concurrent workers decide one
 * after another and the limits cannot be overshot. Locks are always taken in
 * that order, and the two kinds use separate keyspaces, so they cannot
 * deadlock.
 */
export class PgCommandSpendStore implements CommandSpendStore {
  constructor(private readonly db: TransactionalDb) {}

  async spend(request: SpendRequest): Promise<RateDecision> {
    return this.db.transaction(async (tx) => {
      await tx.query(
        `SELECT pg_advisory_xact_lock($1::int, hashtext($2)), pg_advisory_xact_lock($3::int, hashtext($4))`,
        [LOCK_ACTOR, request.actorKey, LOCK_PR, request.prKey],
      );
      const existing = await tx.query(`SELECT 1 FROM authz_command_spend WHERE spend_id = $1`, [
        request.spendId,
      ]);
      const actorTimes = await this.times(tx, "actor_key", request.actorKey, request, "perActor");
      const prTimes = await this.times(tx, "pr_key", request.prKey, request, "perPr");
      const decision = decideSpend(request, {
        alreadySpent: existing.rows.length > 0,
        actorTimes,
        prTimes,
      });
      if (decision.allowed && !decision.replay) {
        await tx.query(
          `INSERT INTO authz_command_spend (spend_id, actor_key, pr_key, at) VALUES ($1, $2, $3, $4)`,
          [request.spendId, request.actorKey, request.prKey, request.at],
        );
      }
      return decision;
    });
  }

  private async times(
    tx: Queryable,
    column: "actor_key" | "pr_key",
    key: string,
    request: SpendRequest,
    which: "perActor" | "perPr",
  ): Promise<Date[]> {
    const since = windowStart(request.at, request.limits[which]);
    // An unusable limit is refused by decideSpend; nothing needs reading for it.
    if (since === null) return [];
    const result = await tx.query(
      `SELECT at FROM authz_command_spend WHERE ${column} = $1 AND at > $2 ORDER BY at`,
      [key, since],
    );
    return result.rows.map((row) => row["at"]).filter((at): at is Date => at instanceof Date);
  }

  async prune(before: Date, limit: number): Promise<number> {
    const result = await this.db.query(
      `DELETE FROM authz_command_spend
        WHERE spend_id IN (SELECT spend_id FROM authz_command_spend WHERE at < $1 LIMIT $2)`,
      [before, clampLimit(limit, 1000, 10_000)],
    );
    return result.rowCount ?? 0;
  }
}

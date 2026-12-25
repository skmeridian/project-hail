/**
 * The Postgres breaker store.
 *
 * Invariants protected here: one breaker per scope (primary key);
 * `openIfAbsent` never replaces an unexpired breaker, so exactly one caller
 * learns that it opened; `claimProbe` is a single conditional UPDATE, so a
 * due probe goes to exactly one worker; every open, replace and close is
 * written to the audit table in the same statement.
 */
import type { ProbingBreakerStore } from "./breakers.js";
import type { Queryable as DbQueryable } from "./db.js";
import type { BreakerRecord, BudgetScope, JsonObject } from "./types.js";
import type { Queryable } from "./usageStore.js";

const COLUMNS = "scope, scope_id, reason, opened_at, until, next_probe_at, detail";

function isDate(value: unknown): value is Date {
  return value instanceof Date;
}

function toRecord(row: Record<string, unknown>): BreakerRecord {
  const detail = row["detail"];
  return {
    scope: String(row["scope"]) as BudgetScope,
    scopeId: String(row["scope_id"]),
    reason: String(row["reason"]),
    openedAt: isDate(row["opened_at"]) ? row["opened_at"] : new Date(0),
    until: isDate(row["until"]) ? row["until"] : null,
    nextProbeAt: isDate(row["next_probe_at"]) ? row["next_probe_at"] : null,
    detail:
      typeof detail === "object" && detail !== null && !Array.isArray(detail)
        ? (detail as JsonObject)
        : {},
  };
}

function values(b: Omit<BreakerRecord, "openedAt">, now: Date): unknown[] {
  return [b.scope, b.scopeId, b.reason, now, b.until, b.nextProbeAt, JSON.stringify(b.detail)];
}

/**
 * Moves the pause of one pull request to its new key after a repository
 * rename, inside the transaction that moved the thread. A pause already open
 * under the new key is newer and stands. A pause of a whole repository is not
 * moved: it is known only by name, and another repository may have that name
 * by now.
 */
export async function rekeyBreaker(tx: DbQueryable, from: string, to: string): Promise<void> {
  await tx.query(
    `UPDATE breaker SET scope_id = $2 WHERE scope = 'thread' AND scope_id = $1
       AND NOT EXISTS (SELECT 1 FROM breaker WHERE scope = 'thread' AND scope_id = $2)`,
    [from, to],
  );
  await tx.query(`DELETE FROM breaker WHERE scope = 'thread' AND scope_id = $1`, [from]);
}

/**
 * Builds the breaker store over a database connection. Requires
 * `migrations/111_breakers.sql`. `now` supplies the opening time for the
 * contract methods that do not take one.
 */
export function createBreakerStore(db: Queryable, now: () => Date): ProbingBreakerStore {
  return {
    async listOpen(at: Date): Promise<BreakerRecord[]> {
      const result = await db.query(
        `SELECT ${COLUMNS} FROM breaker WHERE until IS NULL OR until > $1
          ORDER BY opened_at, scope, scope_id`,
        [at],
      );
      return result.rows.map(toRecord);
    },

    async open(breaker: Omit<BreakerRecord, "openedAt">): Promise<void> {
      await db.query(
        `WITH previous AS (
           SELECT 1 FROM breaker WHERE scope = $1 AND scope_id = $2
         ), written AS (
           INSERT INTO breaker (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
           ON CONFLICT (scope, scope_id) DO UPDATE
             SET reason = EXCLUDED.reason, opened_at = EXCLUDED.opened_at, until = EXCLUDED.until,
                 next_probe_at = EXCLUDED.next_probe_at, detail = EXCLUDED.detail
           RETURNING scope
         )
         INSERT INTO breaker_audit (scope, scope_id, action, reason, actor, at)
         SELECT $1, $2, CASE WHEN EXISTS (SELECT 1 FROM previous) THEN 'replaced' ELSE 'opened' END,
                $3, 'hail', $4
           FROM written`,
        values(breaker, now()),
      );
    },

    async openIfAbsent(breaker: Omit<BreakerRecord, "openedAt">, at: Date): Promise<boolean> {
      const result = await db.query(
        `WITH written AS (
           INSERT INTO breaker (${COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
           ON CONFLICT (scope, scope_id) DO UPDATE
             SET reason = EXCLUDED.reason, opened_at = EXCLUDED.opened_at, until = EXCLUDED.until,
                 next_probe_at = EXCLUDED.next_probe_at, detail = EXCLUDED.detail
             WHERE breaker.until IS NOT NULL AND breaker.until <= EXCLUDED.opened_at
           RETURNING scope
         )
         INSERT INTO breaker_audit (scope, scope_id, action, reason, actor, at)
         SELECT $1, $2, 'opened', $3, 'hail', $4 FROM written
         RETURNING id`,
        values(breaker, at),
      );
      return result.rowCount === 1;
    },

    async get(scope: BudgetScope, scopeId: string): Promise<BreakerRecord | null> {
      const result = await db.query(
        `SELECT ${COLUMNS} FROM breaker WHERE scope = $1 AND scope_id = $2`,
        [scope, scopeId],
      );
      const row = result.rows[0];
      return row === undefined ? null : toRecord(row);
    },

    async close(scope: BudgetScope, scopeId: string, actor: string): Promise<boolean> {
      const result = await db.query(
        `WITH removed AS (
           DELETE FROM breaker WHERE scope = $1 AND scope_id = $2 RETURNING reason
         )
         INSERT INTO breaker_audit (scope, scope_id, action, reason, actor, at)
         SELECT $1, $2, 'closed', reason, $3, $4 FROM removed
         RETURNING id`,
        [scope, scopeId, actor, now()],
      );
      return result.rowCount === 1;
    },

    async claimProbe(
      scope: BudgetScope,
      scopeId: string,
      at: Date,
      leaseUntil: Date,
    ): Promise<BreakerRecord | null> {
      const result = await db.query(
        `UPDATE breaker SET next_probe_at = $4
          WHERE scope = $1 AND scope_id = $2 AND until IS NULL
            AND next_probe_at IS NOT NULL AND next_probe_at <= $3
          RETURNING ${COLUMNS}`,
        [scope, scopeId, at, leaseUntil],
      );
      const row = result.rows[0];
      return row === undefined ? null : toRecord(row);
    },

    async probeFailed(scope: BudgetScope, scopeId: string, nextProbeAt: Date): Promise<void> {
      await db.query(
        `UPDATE breaker
            SET next_probe_at = $3,
                detail = jsonb_set(
                  detail, '{probeAttempts}',
                  to_jsonb(
                    CASE WHEN jsonb_typeof(detail -> 'probeAttempts') = 'number'
                         THEN (detail ->> 'probeAttempts')::numeric ELSE 0 END + 1
                  )
                )
          WHERE scope = $1 AND scope_id = $2`,
        [scope, scopeId, nextProbeAt],
      );
    },
  };
}

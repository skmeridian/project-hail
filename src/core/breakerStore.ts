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
import { currentThread } from "./threadNames.js";
import type { BreakerRecord, BreakerStore, BudgetScope, JsonObject } from "./types.js";
import type { Queryable } from "./usageStore.js";

type PausedBy = NonNullable<Parameters<BreakerStore["listOpen"]>[1]>;

const COLUMNS = "scope, scope_id, reason, opened_at, until, next_probe_at, detail";

/**
 * The repository a new pause is for: the one that has the name `$2` now. No
 * row when the code host gave no id, or when repositories on two code hosts
 * share the name; the pause then applies by name.
 */
const OWNER = `owner AS (
           SELECT n.forge, n.repo_id FROM repo_name n
           WHERE $1::text = 'repo' AND n.held AND n.repo = $2::text
             AND NOT EXISTS (SELECT 1 FROM repo_name m
                             WHERE m.held AND m.repo = n.repo AND m.forge <> n.forge)
             AND NOT EXISTS (SELECT 1 FROM thread t
                             WHERE t.repo = n.repo AND t.forge <> n.forge AND t.repo_id IS NULL))`;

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
 * under the new key is newer and stands. The pause of a whole repository is
 * moved by `seeRepoName`.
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
 * The open breakers that apply to one pull request, found by what the thread
 * and the repository are and not by what the caller calls them: a job that
 * runs during a rename still has the old names. They are returned under the
 * caller's names.
 */
async function openFor(db: Queryable, at: Date, subject: PausedBy): Promise<BreakerRecord[]> {
  const thread = await currentThread(db, subject.threadKey);
  const result = await db.query(
    `SELECT ${COLUMNS} FROM breaker
      WHERE (until IS NULL OR until > $1)
        AND CASE scope
              WHEN 'thread' THEN scope_id = $2
              WHEN 'repo' THEN
                CASE WHEN repo_id IS NOT NULL AND $5::text IS NOT NULL
                     THEN repo_id = $5::text AND forge = $4
                     ELSE scope_id = $3 END
              ELSE true END
      ORDER BY opened_at, scope, scope_id`,
    [
      at,
      thread?.threadKey ?? subject.threadKey,
      thread?.repo ?? subject.repo,
      thread?.forge ?? "",
      thread?.repoId ?? null,
    ],
  );
  return result.rows.map(toRecord).map((row) => {
    if (row.scope === "thread") return { ...row, scopeId: subject.threadKey };
    return row.scope === "repo" ? { ...row, scopeId: subject.repo } : row;
  });
}

/**
 * Builds the breaker store over a database connection. Requires
 * migrations `111` and `115` and the `thread` table. `now` supplies the
 * opening time for the contract methods that do not take one.
 */
export function createBreakerStore(db: Queryable, now: () => Date): ProbingBreakerStore {
  return {
    async listOpen(at: Date, subject?: PausedBy): Promise<BreakerRecord[]> {
      if (subject !== undefined) return openFor(db, at, subject);
      const result = await db.query(
        `SELECT ${COLUMNS} FROM breaker WHERE until IS NULL OR until > $1
          ORDER BY opened_at, scope, scope_id`,
        [at],
      );
      return result.rows.map(toRecord);
    },

    async open(breaker: Omit<BreakerRecord, "openedAt">): Promise<void> {
      await db.query(
        `WITH ${OWNER}, previous AS (
           SELECT 1 FROM breaker WHERE scope = $1 AND scope_id = $2
         ), written AS (
           INSERT INTO breaker (${COLUMNS}, forge, repo_id)
           SELECT $1::text, $2::text, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz, $7::jsonb,
                  o.forge, o.repo_id FROM (SELECT 1) one LEFT JOIN owner o ON true
           ON CONFLICT (scope, scope_id) DO UPDATE
             SET reason = EXCLUDED.reason, opened_at = EXCLUDED.opened_at, until = EXCLUDED.until,
                 next_probe_at = EXCLUDED.next_probe_at, detail = EXCLUDED.detail,
                 forge = EXCLUDED.forge, repo_id = EXCLUDED.repo_id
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
        `WITH ${OWNER}, written AS (
           INSERT INTO breaker (${COLUMNS}, forge, repo_id)
           SELECT $1::text, $2::text, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz, $7::jsonb,
                  o.forge, o.repo_id FROM (SELECT 1) one LEFT JOIN owner o ON true
           ON CONFLICT (scope, scope_id) DO UPDATE
             SET reason = EXCLUDED.reason, opened_at = EXCLUDED.opened_at, until = EXCLUDED.until,
                 next_probe_at = EXCLUDED.next_probe_at, detail = EXCLUDED.detail,
                 forge = EXCLUDED.forge, repo_id = EXCLUDED.repo_id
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

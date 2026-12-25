/**
 * The Postgres breaker store.
 *
 * Invariants protected here: one breaker per scope (primary key);
 * `openIfAbsent` never replaces an unexpired breaker, so exactly one caller
 * learns that it opened; `claimProbe` is a single conditional UPDATE, so a
 * due probe goes to exactly one worker; every open, replace and close is
 * written to the audit table in the same statement; a pause of a repository
 * is stored with the repository's immutable id wherever the code host has one.
 */
import type { ProbingBreakerStore } from "./breakers.js";
import type { Queryable as DbQueryable } from "./db.js";
import { currentThread } from "./threadNames.js";
import type { BreakerRecord, BreakerStore, BudgetScope, JsonObject, NewBreaker } from "./types.js";
import type { Queryable } from "./usageStore.js";

type PausedBy = NonNullable<Parameters<BreakerStore["listOpen"]>[1]>;

const COLUMNS = "scope, scope_id, reason, opened_at, until, next_probe_at, detail";

/**
 * Where a new breaker is listed and which repository it is for. For scope
 * `repo` that is the repository of thread `$8`, by the key the thread has or
 * had: under its name, or under its id while it has no name of its own. The
 * id is null only where the code host reports none. The row of `repo_name` is
 * locked, so a rename at the same time comes first or finds this pause.
 */
const TARGET = `t AS (
           SELECT forge, repo_id, repo FROM thread
            WHERE $1::text = 'repo' AND (thread_key = $8::text OR former_keys @> ARRAY[$8::text])
            ORDER BY (thread_key = $8::text) DESC, updated_at DESC LIMIT 1
         ), n AS (
           SELECT n.forge, n.repo_id, n.repo, n.held FROM repo_name n
            WHERE n.forge = (SELECT forge FROM t)
              AND (n.repo_id = (SELECT repo_id FROM t)
                OR ((SELECT repo_id FROM t) IS NULL AND n.held AND n.repo = (SELECT repo FROM t)))
              FOR SHARE
         ), target AS (
           SELECT $2::text AS scope_id, NULL::text AS forge, NULL::text AS repo_id
            WHERE $1::text <> 'repo'
           UNION ALL
           SELECT CASE WHEN n.repo_id IS NULL THEN t.repo
                       WHEN n.held AND NOT EXISTS (
                         SELECT 1 FROM thread o WHERE o.repo = n.repo AND o.forge <> n.forge) THEN n.repo
                       ELSE 'id:' || n.repo_id || CASE n.forge WHEN '' THEN '' ELSE '@' || n.forge END END,
                  n.forge, n.repo_id
             FROM t LEFT JOIN n ON true)`;

/** The insert both ways of opening share; each adds when an existing row gives way. */
const WRITE = `INSERT INTO breaker (${COLUMNS}, forge, repo_id)
           SELECT $1::text, target.scope_id, $3, $4::timestamptz, $5::timestamptz, $6::timestamptz,
                  $7::jsonb, target.forge, target.repo_id FROM target`;
const REPLACE = `ON CONFLICT (scope, scope_id) DO UPDATE
             SET reason = EXCLUDED.reason, opened_at = EXCLUDED.opened_at, until = EXCLUDED.until,
                 next_probe_at = EXCLUDED.next_probe_at, detail = EXCLUDED.detail,
                 forge = EXCLUDED.forge, repo_id = EXCLUDED.repo_id`;

const ANSWER = `SELECT (SELECT count(*) FROM target)::int AS targets,
                (SELECT count(*) FROM audited)::int AS opened`;

/** Whether the breaker was opened. Throws when no thread led to the repository: then nothing is paused. */
function opened(result: { readonly rows: readonly Record<string, unknown>[] }): boolean {
  const row = result.rows[0];
  if (row?.["targets"] !== 1) throw new Error("breaker: the thread of the repository is not known");
  return row["opened"] === 1;
}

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

function values(b: NewBreaker, now: Date): unknown[] {
  const threadKey = b.scope === "repo" ? b.threadKey : null;
  const detail = JSON.stringify(b.detail);
  return [b.scope, b.scopeId, b.reason, now, b.until, b.nextProbeAt, detail, threadKey];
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

    async open(breaker: NewBreaker): Promise<void> {
      const result = await db.query(
        `WITH ${TARGET}, previous AS (
           SELECT 1 FROM breaker b JOIN target ON b.scope_id = target.scope_id WHERE b.scope = $1
         ), written AS (
           ${WRITE}
           ${REPLACE}
           RETURNING scope_id
         ), audited AS (
           INSERT INTO breaker_audit (scope, scope_id, action, reason, actor, at)
           SELECT $1, scope_id,
                  CASE WHEN EXISTS (SELECT 1 FROM previous) THEN 'replaced' ELSE 'opened' END,
                  $3, 'hail', $4
             FROM written RETURNING 1
         )
         ${ANSWER}`,
        values(breaker, now()),
      );
      opened(result);
    },

    async openIfAbsent(breaker: NewBreaker, at: Date): Promise<boolean> {
      const result = await db.query(
        `WITH ${TARGET}, written AS (
           ${WRITE}
            WHERE NOT EXISTS (
              SELECT 1 FROM breaker b
               WHERE b.scope = 'repo' AND b.forge = target.forge AND b.repo_id = target.repo_id
                 AND (b.until IS NULL OR b.until > $4))
           ${REPLACE}
             WHERE breaker.until IS NOT NULL AND breaker.until <= EXCLUDED.opened_at
           RETURNING scope_id
         ), audited AS (
           INSERT INTO breaker_audit (scope, scope_id, action, reason, actor, at)
           SELECT $1, scope_id, 'opened', $3, 'hail', $4 FROM written RETURNING 1
         )
         ${ANSWER}`,
        values(breaker, at),
      );
      return opened(result);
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

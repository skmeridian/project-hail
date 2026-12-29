/**
 * The Postgres usage ledger.
 *
 * Invariants protected here: a run is recorded once however often its job is
 * delivered (`reserve` is an insert that does nothing on conflict); a row is
 * settled once, from `reserved` or `expired`; a reservation counts as spend
 * (tokens and cost) until settled, and still counts after it expires; a run
 * that reports no cost settles at the cost it held, marked estimated, never
 * at zero dollars.
 * Every statement is a single idempotent statement, so a replay after a lost
 * connection cannot double-count.
 */
import type { Queryable as DbQueryable } from "./db.js";
import type { FencedStoreOptions } from "./ownershipFence.js";
import { currentThread } from "./threadNames.js";
import { reservedCost } from "./usage.js";
import type {
  LedgerEntry,
  UsageFilter,
  UsageLedger,
  UsageReservation,
  UsageRollup,
  UsageSettlement,
  UsageTotals,
} from "./usage.js";

/**
 * The one thing these stores need from a database: run a parameterised
 * statement. A `pg` pool or client fits; so does a transaction wrapper.
 */
export interface Queryable {
  query(
    text: string,
    values?: readonly unknown[],
  ): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}

const WHERE = `
  ($1::text IS NULL OR run_id = $1)
  AND ($2::text IS NULL OR thread_key = $2)
  AND ($3::text IS NULL OR repo = $3)
  AND ($4::text IS NULL OR runner = $4)
  AND ($5::text IS NULL OR head_sha = $5)
  AND ($6::text IS NULL OR role = $6)
  AND ($7::timestamptz IS NULL OR started_at >= $7)`;

/**
 * {@link WHERE} for what a pull request spent. Hail plans and builds an issue
 * under the key of the issue, so for a pull request that it built the runs of
 * that build count too: those since the opt-in, because an earlier round had a
 * pull request of its own. They stay booked where they are, once.
 *
 * A repository id is unique within one code host only. `thread.forge` is
 * empty for the default one, whose id is `$8`.
 */
const WHERE_WITH_BUILD = WHERE.replace(
  "thread_key = $2)",
  `thread_key = $2 OR run_id IN (
     SELECT spent.run_id
       FROM thread own
       JOIN build_item b ON b.repo_id = own.repo_id AND b.pull_number = own.pr
                        AND b.forge = COALESCE(NULLIF(own.forge, ''), $8)
       JOIN usage_ledger spent
         ON spent.thread_key = 'issue:' || b.forge || '@' || b.repo_id || '#' || b.issue::text
        AND (b.opted_at IS NULL OR spent.started_at >= b.opted_at)
      WHERE own.thread_key = $2))`,
);

// Sums are cast to float8 so the driver returns numbers, not strings.
const SUMS = `
  COALESCE(SUM(input_tokens), 0)::float8 AS input_tokens,
  COALESCE(SUM(output_tokens), 0)::float8 AS output_tokens,
  COALESCE(SUM(cost_usd), 0)::float8 AS cost_usd,
  COUNT(*)::int AS agent_runs,
  (COUNT(DISTINCT (thread_key, round))
     FILTER (WHERE round IS NOT NULL AND thread_key NOT LIKE 'issue:%'))::int AS rounds,
  COALESCE(SUM(duration_ms), 0)::float8 AS duration_ms,
  COALESCE(bool_or(estimated), false) AS estimated`;

function params(filter: UsageFilter): unknown[] {
  return [
    filter.runId ?? null,
    filter.threadKey ?? null,
    filter.repo ?? null,
    filter.runner ?? null,
    filter.headSha ?? null,
    filter.role ?? null,
    filter.since ?? null,
  ];
}

function num(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

function totalsFrom(row: Record<string, unknown> | undefined): UsageTotals {
  const inputTokens = num(row?.["input_tokens"]);
  const outputTokens = num(row?.["output_tokens"]);
  return {
    tokens: inputTokens + outputTokens,
    inputTokens,
    outputTokens,
    costUsd: num(row?.["cost_usd"]),
    agentRuns: num(row?.["agent_runs"]),
    rounds: num(row?.["rounds"]),
    wallClockSeconds: Math.round(num(row?.["duration_ms"]) / 1000),
    estimated: row?.["estimated"] === true,
  };
}

function rollups(rows: Record<string, unknown>[]): UsageRollup[] {
  return rows.map((row) => ({ key: String(row["key"]), ...totalsFrom(row) }));
}

function entryFrom(row: Record<string, unknown>): LedgerEntry {
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  const date = (value: unknown): Date | null => (value instanceof Date ? value : null);
  const state = text(row["state"]);
  return {
    runId: String(row["run_id"]),
    threadKey: String(row["thread_key"]),
    repo: String(row["repo"]),
    role: String(row["role"]),
    runner: String(row["runner"]),
    model: text(row["model"]),
    round: typeof row["round"] === "number" ? row["round"] : null,
    headSha: text(row["head_sha"]),
    state: state === "settled" || state === "expired" ? state : "reserved",
    inputTokens: num(row["input_tokens"]),
    outputTokens: num(row["output_tokens"]),
    ...(row["cached_input_tokens"] === null
      ? {}
      : { cachedInputTokens: num(row["cached_input_tokens"]) }),
    ...(row["cost_usd"] === null ? {} : { costUsd: num(row["cost_usd"]) }),
    durationMs: num(row["duration_ms"]),
    estimated: row["estimated"] === true,
    at: date(row["started_at"]) ?? new Date(0),
    expiresAt: date(row["expires_at"]) ?? new Date(0),
    settledAt: date(row["settled_at"]),
  };
}

/**
 * A database that can run several statements as one transaction. The callback
 * gets a connection bound to the transaction; it commits when the callback
 * resolves and rolls back when it throws.
 */
export interface TransactionalDb extends Queryable {
  transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
}

/** Builds the usage ledger over a database connection. Requires `migrations/110_usage.sql` and the `thread` table. */
export function createUsageLedger(db: Queryable, defaultForgeId: string): UsageLedger {
  return {
    async currentNames(threadKey: string, repo: string) {
      return (await currentThread(db, threadKey)) ?? { threadKey, repo };
    },

    async reserve(r: UsageReservation): Promise<boolean> {
      const result = await db.query(
        `INSERT INTO usage_ledger
           (run_id, thread_key, repo, role, runner, model, round, head_sha,
            state, input_tokens, cost_usd, estimated, started_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'reserved', $9, $10, true, $11, $12)
         ON CONFLICT (run_id) DO NOTHING`,
        [
          r.runId,
          r.threadKey,
          r.repo,
          r.role,
          r.runner,
          r.model,
          r.round,
          r.headSha,
          Math.max(0, Math.round(r.estimatedTokens)),
          reservedCost(r.estimatedCostUsd),
          r.at,
          r.expiresAt,
        ],
      );
      return result.rowCount === 1;
    },

    async settle(runId: string, s: UsageSettlement, settledAt: Date): Promise<boolean> {
      const result = await db.query(
        `UPDATE usage_ledger
            SET state = 'settled',
                input_tokens = $2,
                output_tokens = $3,
                cached_input_tokens = $4,
                -- Mirrors settledCost(): reported, else held, else the unpriced ceiling.
                cost_usd = COALESCE($5::numeric, cost_usd, $10::numeric),
                duration_ms = $6,
                estimated = $7 OR ($5::numeric IS NULL
                                   AND COALESCE(cost_usd, $10::numeric) IS NOT NULL),
                model = COALESCE($8, model),
                settled_at = $9
          WHERE run_id = $1 AND state IN ('reserved', 'expired')`,
        [
          runId,
          s.usage.inputTokens,
          s.usage.outputTokens,
          s.usage.cachedInputTokens ?? null,
          s.usage.costUsd ?? null,
          Math.max(0, Math.round(s.durationMs)),
          s.usage.estimated,
          s.model,
          settledAt,
          reservedCost(s.unpricedCostUsd),
        ],
      );
      return result.rowCount === 1;
    },

    async release(runId: string): Promise<boolean> {
      const result = await db.query(
        `DELETE FROM usage_ledger WHERE run_id = $1 AND state IN ('reserved', 'expired')`,
        [runId],
      );
      return result.rowCount === 1;
    },

    async expireReservations(now: Date): Promise<number> {
      const result = await db.query(
        `UPDATE usage_ledger
            SET state = 'expired', estimated = true, settled_at = $1
          WHERE state = 'reserved' AND expires_at <= $1`,
        [now],
      );
      return result.rowCount ?? 0;
    },

    async get(runId: string): Promise<LedgerEntry | null> {
      const result = await db.query(
        `SELECT run_id, thread_key, repo, role, runner, model, round, head_sha, state,
                input_tokens::float8 AS input_tokens, output_tokens::float8 AS output_tokens,
                cached_input_tokens::float8 AS cached_input_tokens, cost_usd::float8 AS cost_usd,
                duration_ms::float8 AS duration_ms, estimated, started_at, expires_at, settled_at
           FROM usage_ledger WHERE run_id = $1`,
        [runId],
      );
      const row = result.rows[0];
      return row === undefined ? null : entryFrom(row);
    },

    async totals(filter: UsageFilter): Promise<UsageTotals> {
      const result = await db.query(
        `SELECT ${SUMS} FROM usage_ledger WHERE ${
          filter.threadKey === undefined ? WHERE : WHERE_WITH_BUILD
        }`,
        filter.threadKey === undefined ? params(filter) : [...params(filter), defaultForgeId],
      );
      return totalsFrom(result.rows[0]);
    },

    async byDay(filter: UsageFilter): Promise<UsageRollup[]> {
      const result = await db.query(
        `SELECT to_char(started_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS key, ${SUMS}
           FROM usage_ledger WHERE ${WHERE}
          GROUP BY 1 ORDER BY 1`,
        params(filter),
      );
      return rollups(result.rows);
    },

    async byThread(filter: UsageFilter): Promise<UsageRollup[]> {
      const result = await db.query(
        `SELECT thread_key AS key, ${SUMS}
           FROM usage_ledger WHERE ${WHERE}
          GROUP BY thread_key
          ORDER BY SUM(input_tokens + output_tokens) DESC, thread_key`,
        params(filter),
      );
      return rollups(result.rows);
    },
  };
}

/** Taken by whoever checks and reserves, and by a rename, so neither misses the other's rows. */
const LOCK_LEDGER = "SELECT pg_advisory_xact_lock(hashtext('hail.usage_ledger'))";

/**
 * Moves a pull request's usage to its new key and repository name after a
 * rename, inside the transaction that moved the thread, so its budgets keep
 * what was already spent.
 */
export async function rekeyUsage(
  tx: DbQueryable,
  from: string,
  to: string,
  repo: string,
): Promise<void> {
  await tx.query(LOCK_LEDGER);
  await tx.query(`UPDATE usage_ledger SET thread_key = $2, repo = $3 WHERE thread_key = $1`, [
    from,
    to,
    repo,
  ]);
}

/**
 * Makes the usage of a repository's other pull requests count under its
 * current name. Called when a thread is created or re-keyed: the others are
 * re-keyed only when they are next seen, but what they spent counts against
 * the repository at once.
 *
 * They are found by the immutable repository id and never by the old name,
 * which another repository may have taken since.
 */
export async function moveRepoUsage(
  tx: DbQueryable,
  threadKey: string,
  repo: string,
): Promise<void> {
  const stale = await tx.query<{ thread_key: string }>(
    `SELECT t.thread_key FROM thread own
     JOIN thread t ON t.forge = own.forge AND t.repo_id = own.repo_id
     WHERE own.thread_key = $1 AND t.repo <> $2`,
    [threadKey, repo],
  );
  if (stale.rowCount === 0) return;
  await tx.query(LOCK_LEDGER);
  await tx.query(
    `UPDATE usage_ledger SET repo = $2 WHERE thread_key = ANY($1::text[]) AND repo <> $2`,
    [stale.rows.map((row) => row.thread_key), repo],
  );
}

/**
 * Runs a block with exclusive access to the ledger: at most one such block is
 * in progress at a time across every worker and host, and what it writes
 * commits or rolls back as a whole. This is what lets a budget be checked and
 * reserved without another worker slipping in between. `threadKey` names the
 * thread the block reserves for.
 */
export type ExclusiveLedger = <T>(
  threadKey: string,
  fn: (ledger: UsageLedger) => Promise<T>,
) => Promise<T>;

/**
 * Exclusive ledger access on Postgres: a transaction holding a
 * transaction-scoped advisory lock, which is released on commit or rollback
 * even if the worker dies. Reservations are rare (one per agent run), so one
 * lock for the whole ledger costs nothing measurable.
 *
 * The block runs behind the ownership fence, which is taken before the lock:
 * a reservation is the permission to start a paid run, so a stale owner must
 * not get one. Settling, releasing and expiring happen outside such a block
 * and are not fenced: the money was spent, or not, whoever owns the
 * repository now.
 */
export function exclusiveLedger(
  db: TransactionalDb,
  { fence, defaultForgeId }: FencedStoreOptions & { readonly defaultForgeId: string },
): ExclusiveLedger {
  return (threadKey, fn) =>
    db.transaction(async (tx) => {
      await fence(tx, threadKey);
      await tx.query(LOCK_LEDGER);
      return fn(createUsageLedger(tx, defaultForgeId));
    });
}

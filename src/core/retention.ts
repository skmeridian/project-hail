/**
 * Database retention: deletes rows that are finished and older than their
 * table's limit, in bounded batches so a large backlog never holds a long
 * lock or a long transaction. Run by the janitor (`hail gc`, `hail tick`).
 *
 * Only rows that are final are ever eligible: a queued or claimed job, a
 * running agent run and a live resource row are never deleted, whatever
 * their age. What a limit or a "did I do this already" check reads about a
 * pull request outlives the pull request ({@link RetentionRule.pullRequest}).
 */
import type { CleanupLog } from "./resourceTracking.js";
import type { Queryable } from "./resourcesPg.js";
import { BUILD_ITEM_DELETABLE } from "./buildItems.js";
import { SHADOW_COMMIT_NEEDED } from "./shadowCommits.js";

/** How one table is pruned. Identifiers and `where` are code constants, never user input. */
export interface RetentionRule {
  readonly table: string;
  /** The timestamp a row's age is measured from. */
  readonly timeColumn: string;
  /** Extra SQL condition restricting deletion to final rows. `$1` is the time before which a row is old. */
  readonly where?: string;
  /**
   * For a table with a `thread_key` whose rows are read while the pull
   * request is open. A row then goes only when it is old AND the pull request
   * has been closed for as long as `keepDays` (`thread.closed_at`). An open
   * one keeps its rows whatever their age, and so does one that nobody has
   * seen closed. The two values differ only for a key that no thread has:
   * - `must-be-closed`: the row stays. For what bounds or records Hail's work.
   * - `not-open`: age decides. For rows that also exist for pull requests Hail
   *   never took up. A thread row is never deleted, so its absence proves
   *   that. These rows keep the key a rename took away, so a thread's former
   *   keys count as well.
   */
  readonly pullRequest?: "must-be-closed" | "not-open";
  /**
   * For a table whose rows add up to something a limit still needs when the
   * pull request is opened again: SQL that takes the rows named in `doomed`
   * down to that, instead of deleting them. It returns one row for each, and
   * `where` leaves out what it made.
   */
  readonly instead?: string;
  /**
   * A setting that lifts the table's append-only trigger. The deleting
   * statement sets it and takes it back itself, so nothing else can delete
   * with it, not even what follows in a transaction of the caller.
   */
  readonly lift?: string;
  /**
   * SQL condition for rows that stay however old they are. Those past the
   * limit are counted in {@link RetentionResult.kept}, so that they are seen.
   */
  readonly keep?: string;
  /** Rows older than this many days are deleted. `null` keeps everything. */
  readonly keepDays: number | null;
}

/** Days to keep each kind of finished row. `null` keeps it for ever. */
export interface RetentionDays {
  readonly delivery: number | null;
  readonly job: number | null;
  readonly agentRun: number | null;
  readonly effect: number | null;
  readonly audit: number | null;
  readonly resource: number | null;
  /** Processed object versions (`processed_event`). */
  readonly processedEvent: number | null;
  /** Remembered security scans (`scan_result`). A deleted one is only scanned again. */
  readonly scanResult: number | null;
  /** Commits a fix made in shadow mode (`shadow_commit`): content of the repository. */
  readonly shadowCommit: number | null;
  /** What those commits change, for a person (`shadow_patch`), from the time the pull request closed. */
  readonly shadowPatch: number | null;
  /** Usage of finished agent runs (`usage_ledger`). Budgets with a longer window would count too little. */
  readonly usage: number | null;
  /** Patches of interrupted agent runs (`preserved_work`), taken over or not. */
  readonly preservedWork: number | null;
  /** What Hail knows about a pull request, counted from its closing. */
  readonly closedPullRequest: number | null;
  /**
   * A finished issue Hail may build (`done` or `stopped`). Not configurable
   * yet: there is no setting, and the default is kept. `opening` is never deleted.
   */
  readonly buildItem: number | null;
}

/** Defaults: long enough to debug last month's pull request, short enough to stay small. */
export const DEFAULT_RETENTION_DAYS: RetentionDays = {
  delivery: 30,
  job: 30,
  agentRun: 90,
  effect: 180,
  audit: 365,
  resource: 30,
  processedEvent: 30,
  scanResult: 30,
  shadowCommit: 7,
  shadowPatch: 14,
  usage: 400,
  preservedWork: 30,
  closedPullRequest: 180,
  buildItem: 180,
};

/** The `kind` of a row of `work_log` that stands for many. */
const WORK_SUM = "sum";

/**
 * One stretch as long as all the rows together, from where the first began.
 * The jobs of a pull request run one at a time, so it ends no later than the
 * last did. The limit asks for the time since a first opt-in (`loop_start`)
 * and up to an extension (`limit_grant`), so rows on two sides of one of
 * those times are kept apart.
 */
const SUM_OF_WORK = `, gone AS (
  DELETE FROM work_log WHERE ctid IN (SELECT ctid FROM doomed) RETURNING *
), parted AS (
  SELECT g.*, (SELECT count(*) FROM (
                 SELECT started_at AS at FROM loop_start WHERE thread_key = g.thread_key
                 UNION ALL SELECT granted_at FROM limit_grant WHERE thread_key = g.thread_key
               ) AS mark WHERE mark.at <= g.started_at) AS part
  FROM gone g
), kept AS (
  INSERT INTO work_log (thread_key, kind, started_at, ended_at)
  SELECT thread_key, '${WORK_SUM}', min(started_at), min(started_at) + sum(ended_at - started_at)
  FROM parted GROUP BY thread_key, part
) SELECT 1 FROM gone`;

/** That there was an attempt, and which extension it used; not at which commits and files. */
const BARE_ATTEMPT = `UPDATE conflict_try
  SET head = '', base = '', files = '[{"path": ""}]',
      made_head = CASE WHEN made_head IS NOT NULL THEN '' END
  WHERE ctid IN (SELECT ctid FROM doomed)`;

/** Nobody knows whether the act happened. Without the row Hail could do it a second time. */
const UNSETTLED = "effect.state = 'attempted'";

/** The push of a complete round that was bought with an extension: the reviews after it are not charged. */
const BOUGHT_PUSH = `effect.kind = 'fix-push' AND EXISTS (
  SELECT 1 FROM limit_grant g
  WHERE g.thread_key = effect.thread_key AND g.used_limit = 'fix.max_rounds_per_pr'
    AND g.head = effect.detail->>'startHead')`;

/**
 * The kinds of `effect` that say that a person's word was already acted on.
 * They stay for good: a pull request can be opened again after years with all
 * its comments and reviews, and without the row an old one would count as new.
 *
 * Invariant: the row names no person. One that does goes with the others, and
 * is only of a kind whose loss makes Hail ask again: an approval, a cleared
 * review.
 */
export const ANSWERED_KINDS = [
  "command", // The commands of a comment ran: an old `fix` would buy another run.
  "unhold-at", // Until when holds are lifted: an old `hold` would hold again.
  "on-at", // Until when an `off` is answered: an old one would stop Hail again.
  "base-moved", // Approvals from before a change of the base branch do not count.
  "fix-request-handed-on", // A review started the fixer: it would start it again.
  "fix-request-answered", // What a review asks was settled: it would be work again.
  "fix-decision-cut", // A person's fix or retry ended reuse of earlier decision facts: they would withhold again.
  "still-needed", // A person said that a superseded change is still needed: Hail would ask again.
  "issue.reply", // The answer to a command that did not fit: Hail would answer it again.
  "issue.part", // A part of a split issue was created: Hail would create it again.
  "issue.part-link", // A part was linked to its issue: decided once.
  "hold-line-gone", // Taking the line out did not lift this hold: decided once.
] as const;
const ANSWERED = `effect.kind IN (${ANSWERED_KINDS.map((kind) => `'${kind}'`).join(", ")})`;

/** The effects that no age and no closing takes away, beside those of unknown outcome. */
const LASTING_EFFECT = `(${ANSWERED} OR (${BOUGHT_PUSH}))`;

/**
 * The rows that go when a pull request is forgotten: the table and which of
 * its rows. What stays is what the limits count over the life of the pull
 * request (`step_budget`, `loop_start`, spent extensions without the person,
 * the sums in `work_log` and `conflict_try`), every hold in force, every act
 * whose outcome is not known, and which words of people were acted on.
 */
const FORGOTTEN: readonly (readonly [table: string, rows: string])[] = [
  ["thread_wait", "true"],
  ["hold", "hold.lifted_at IS NOT NULL"],
  ["effect", `NOT (${UNSETTLED}) AND NOT ${LASTING_EFFECT}`],
  ["retry_budget", "true"],
  ["opt_in", "true"],
  ["limit_grant", "limit_grant.used_limit IS NULL"],
  ["command_consent", "true"],
  ["verdict", "true"],
  ["shadow_commit", "true"],
  ["shadow_patch", "true"],
  ["shadow_decision", "true"],
];
const NAMED_GRANT = "limit_grant.used_limit IS NOT NULL AND limit_grant.granted_by_id <> ''";
const OWN_BREAKER = "breaker.scope = 'thread' AND breaker.scope_id";

/**
 * A closed pull request that nothing touches: no job waits, runs or ended
 * within a day (its event may be about to open it again), no agent runs, and
 * no directory is still to be removed. And one that still has something to
 * forget, so that nobody empties it at every pass.
 */
const TO_FORGET = `
  NOT EXISTS (SELECT 1 FROM job j WHERE j.thread_key = thread.thread_key
              AND (j.state IN ('queued', 'claimed') OR j.finished_at > now() - interval '1 day'))
  AND NOT EXISTS (SELECT 1 FROM agent_run a WHERE a.thread_key = thread.thread_key
                  AND a.finished_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM resource r WHERE r.owner_kind = 'thread'
                  AND r.owner_id = thread.thread_key AND r.state <> 'released')
  AND (cycle <> 0 OR phase <> 'idle' OR head_sha IS NOT NULL OR cycle_op IS NOT NULL
       OR EXISTS (SELECT 1 FROM breaker WHERE ${OWN_BREAKER} = thread.thread_key)
       ${[...FORGOTTEN, ["limit_grant", NAMED_GRANT] as const]
         .map(
           ([table, rows]) =>
             `OR EXISTS (SELECT 1 FROM ${table} WHERE ${table}.thread_key = thread.thread_key AND ${rows})`,
         )
         .join("\n       ")})`;

/**
 * Empties the thread and takes its rows away in one statement, so nobody ever
 * sees one without the other. The thread itself stays: a rename finds the
 * holds and the counts of a pull request through it.
 */
const FORGET = `, closed AS (
  SELECT thread_key FROM thread WHERE ctid IN (SELECT ctid FROM doomed)
)${FORGOTTEN.map(
  ([table, rows]) => `, gone_${table} AS (
  DELETE FROM ${table} WHERE thread_key IN (SELECT thread_key FROM closed) AND ${rows}
)`,
).join("")}, gone_breaker AS (
  DELETE FROM breaker WHERE ${OWN_BREAKER} IN (SELECT thread_key FROM closed)
), nameless AS (
  UPDATE limit_grant SET granted_by_id = '', granted_by_login = ''
  WHERE thread_key IN (SELECT thread_key FROM closed) AND ${NAMED_GRANT}
) UPDATE thread SET cycle = 0, phase = 'idle', head_sha = NULL, cycle_op = NULL
  WHERE ctid IN (SELECT ctid FROM doomed)`;

/** The shorter of two limits; `null` keeps everything. */
function sooner(a: number | null, b: number | null): number | null {
  if (a === null || b === null) return a ?? b;
  return Math.min(a, b);
}

const FINISHED = BUILD_ITEM_DELETABLE.map((state) => `'${state}'`).join(", ");

/**
 * The per-table rules. Agent runs come before jobs so that a run row never
 * outlives the job row it refers to by more than one pass.
 *
 * Deleting old deliveries also forgets their ids, so a webhook redelivered
 * after the limit would be accepted again; keep `delivery` at least as long
 * as the code host may redeliver. The comment or review in it is still known
 * by `processed_event`, which an open pull request keeps: a poll that looks
 * back further than the limit must not run an old command again.
 */
export function retentionRules(days: RetentionDays): RetentionRule[] {
  return [
    { table: "delivery", timeColumn: "received_at", keepDays: days.delivery },
    { table: "event_arrival", timeColumn: "looked_at", keepDays: days.delivery },
    {
      table: "site_change",
      timeColumn: "settled_at",
      where: "state <> 'waiting'",
      keepDays: days.audit,
    },
    { table: "site_change", timeColumn: "received_at", where: "state = 'waiting'", keepDays: 7 },
    {
      table: "processed_event",
      timeColumn: "recorded_at",
      pullRequest: "not-open",
      keepDays: days.processedEvent,
    },
    { table: "scan_result", timeColumn: "scanned_at", keepDays: days.scanResult },
    {
      table: "agent_run",
      timeColumn: "finished_at",
      where: "finished_at IS NOT NULL",
      keepDays: days.agentRun,
    },
    {
      table: "job",
      timeColumn: "finished_at",
      where: "state IN ('done', 'failed')",
      pullRequest: "not-open",
      keepDays: days.job,
    },
    {
      table: "effect",
      timeColumn: "created_at",
      where: `NOT ${LASTING_EFFECT}`,
      keep: UNSETTLED,
      // Includes fix-author, update-push and resolve-push. Those vouch for
      // Hail's commits while the pull request is open, so they stay until it is closed.
      pullRequest: "must-be-closed",
      keepDays: days.effect,
    },
    {
      table: "work_log",
      timeColumn: "ended_at",
      where: `kind <> '${WORK_SUM}'`,
      instead: SUM_OF_WORK,
      pullRequest: "must-be-closed",
      keepDays: sooner(days.effect, days.closedPullRequest),
    },
    // An equal decision does not move `decided_at`, so the newest one of a pull request stays until
    // that has been closed that long ($1). One at an earlier head goes by its age.
    {
      table: "shadow_decision",
      timeColumn: "decided_at",
      where: `EXISTS (SELECT 1 FROM shadow_decision n
                      WHERE n.thread_key = shadow_decision.thread_key
                        AND n.decided_at > shadow_decision.decided_at)
              OR EXISTS (SELECT 1 FROM thread t
                         WHERE t.thread_key = shadow_decision.thread_key AND t.closed_at < $1)`,
      keepDays: days.effect,
    },
    {
      table: "shadow_commit",
      timeColumn: "created_at",
      where: `NOT ${SHADOW_COMMIT_NEEDED}`,
      keepDays: days.shadowCommit,
    },
    // People compare after they have merged by hand, so it outlives the commit it belongs to.
    {
      table: "shadow_patch",
      timeColumn: "created_at",
      pullRequest: "must-be-closed",
      keepDays: days.shadowPatch,
    },
    {
      table: "conflict_try",
      timeColumn: "started_at",
      where: "head <> ''",
      instead: BARE_ATTEMPT,
      pullRequest: "must-be-closed",
      keepDays: sooner(days.effect, days.closedPullRequest),
    },
    {
      table: "usage_ledger",
      timeColumn: "started_at",
      // A reservation nobody settled holds no budget once it has expired.
      where: "state <> 'reserved' OR expires_at < $1",
      pullRequest: "not-open",
      keepDays: days.usage,
    },
    { table: "preserved_work", timeColumn: "created_at", keepDays: days.preservedWork },
    {
      table: "build_result",
      timeColumn: "created_at",
      where: `EXISTS (
                SELECT 1 FROM build_item i
                WHERE i.forge = build_result.forge AND i.repo_id = build_result.repo_id
                  AND i.issue = build_result.issue AND i.state IN ('done', 'stopped')
                  AND i.updated_at < $1
              )`,
      keepDays: days.preservedWork,
    },
    { table: "runtime_config_audit", timeColumn: "at", keepDays: days.audit },
    { table: "breaker_audit", timeColumn: "at", keepDays: days.audit },
    { table: "audit", timeColumn: "at", lift: "hail.audit_prune", keepDays: days.audit },
    // The limits on commands count the last hour, so they never lose what they count.
    {
      table: "authz_command_spend",
      timeColumn: "at",
      keepDays: days.audit === null ? null : Math.max(1, days.audit),
    },
    {
      table: "worker_generation",
      timeColumn: "finished_at",
      where: "finished_at IS NOT NULL",
      keepDays: days.job,
    },
    {
      table: "worker_reload_request",
      timeColumn: "completed_at",
      where: "completed_at IS NOT NULL",
      keepDays: days.job,
    },
    // The state of commands is also kept for a pull request nobody ever opted in.
    {
      table: "command_consent",
      timeColumn: "updated_at",
      pullRequest: "not-open",
      keepDays: days.closedPullRequest,
    },
    // After the rules above. A dry run also counts one whose last rows those rules would take.
    {
      table: "thread",
      timeColumn: "closed_at",
      where: TO_FORGET,
      instead: FORGET,
      keepDays: days.closedPullRequest,
    },
    // One row for each kind of work; an old one belongs to an instance that is gone.
    { table: "scheduled_task", timeColumn: "started_at", keepDays: days.resource },
    { table: "forge_pause", timeColumn: "blocked_until", keepDays: days.resource },
    {
      table: "resource",
      timeColumn: "released_at",
      where: "state = 'released'",
      keepDays: days.resource,
    },
    {
      table: "build_item",
      timeColumn: "updated_at",
      where: `state IN (${FINISHED}) AND issue_state = 'closed' AND NOT EXISTS (SELECT 1 FROM build_item other WHERE other.forge = build_item.forge AND other.repo_id = build_item.repo_id AND (other.parent_issue = build_item.issue OR (other.issue = build_item.parent_issue AND (other.state NOT IN (${FINISHED}) OR other.issue_state IS DISTINCT FROM 'closed'))))`,
      keepDays: days.buildItem,
    },
  ];
}

/** Bounds and switches for one retention pass. */
export interface RetentionOptions {
  readonly now?: () => Date;
  /** Rows deleted per statement. Default 1000. */
  readonly batchSize?: number;
  /** Statements per table per pass; the rest waits for the next pass. Default 20. */
  readonly maxBatches?: number;
  /** Count what would be deleted; delete nothing. */
  readonly dryRun?: boolean;
  readonly signal?: AbortSignal;
  readonly log?: CleanupLog;
}

/** What happened to one table. */
export interface RetentionResult {
  readonly table: string;
  /** Rows deleted, or for a dry run the rows that would be. */
  readonly rows: number;
  /**
   * - `done`: everything eligible is gone (or counted).
   * - `more`: the batch bound was reached; the next pass continues.
   * - `off`: the rule keeps everything.
   * - `skipped`: the table does not exist in this database.
   * - `failed`: the database refused, or the rule names a column that does
   *   not exist, so nothing would ever be deleted; see `error` and `code`.
   */
  readonly status: "done" | "more" | "off" | "skipped" | "failed";
  /** Rows past the limit that stay because of {@link RetentionRule.keep}. Absent when there is none. */
  readonly kept?: number;
  readonly error?: string;
  /** For `skipped` and `failed`: the SQLSTATE, or the error's class. Safe to log; `error` may not be. */
  readonly code?: string;
}

const SETTING = /^hail\.[a-z_]{1,50}$/u;
const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/u;
const UNDEFINED_TABLE = "42P01";
const DAY_MS = 24 * 60 * 60_000;

function sqlState(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof error.code === "string" ? error.code : undefined;
  }
  return undefined;
}

/** The condition of {@link RetentionRule.pullRequest}. `$1` is the time before which a row is old. */
function pullRequestEnded(table: string, rule: NonNullable<RetentionRule["pullRequest"]>): string {
  return rule === "must-be-closed"
    ? `EXISTS (SELECT 1 FROM thread t
               WHERE t.thread_key = ${table}.thread_key AND t.closed_at < $1)`
    : `${table}.thread_key IS NOT NULL AND NOT EXISTS (SELECT 1 FROM thread t
                   WHERE (t.thread_key = ${table}.thread_key
                          OR t.former_keys @> ARRAY[${table}.thread_key])
                     AND (t.closed_at IS NULL OR t.closed_at >= $1))`;
}

/** The `n` of the one row a counting statement returns. */
function countIn(rows: readonly unknown[]): number {
  const first = rows[0];
  return typeof first === "object" && first !== null ? Number((first as { n?: unknown }).n) : 0;
}

async function prune(
  db: Queryable,
  rule: RetentionRule & { keepDays: number },
  options: RetentionOptions,
): Promise<RetentionResult> {
  const { table, timeColumn } = rule;
  const cutoff = new Date((options.now ?? (() => new Date()))().getTime() - rule.keepDays * DAY_MS);
  const past = [
    `${timeColumn} < $1`,
    ...(rule.where === undefined ? [] : [`(${rule.where})`]),
    ...(rule.pullRequest === undefined ? [] : [pullRequestEnded(table, rule.pullRequest)]),
  ].join(" AND ");
  const condition = rule.keep === undefined ? past : `${past} AND NOT (${rule.keep})`;
  const count = async (which: string): Promise<number> =>
    countIn((await db.query(`SELECT count(*) AS n FROM ${table} WHERE ${which}`, [cutoff])).rows);
  const ended = async (rows: number, status: "done" | "more"): Promise<RetentionResult> => {
    const kept = rule.keep === undefined ? 0 : await count(`${past} AND (${rule.keep})`);
    return { table, rows, status, ...(kept === 0 ? {} : { kept }) };
  };
  if (options.dryRun === true) return ended(await count(condition), "done");
  const batchSize = options.batchSize ?? 1000;
  const doomed = `doomed AS (
         SELECT ctid FROM ${table} WHERE ${condition}
         ORDER BY ${timeColumn} LIMIT $2 FOR UPDATE SKIP LOCKED
       )`;
  const remove = rule.instead ?? `DELETE FROM ${table} WHERE ctid IN (SELECT ctid FROM doomed)`;
  const statement =
    rule.lift === undefined
      ? `WITH ${doomed} ${remove}`
      : // The count is only known when every row is deleted, so the setting is taken back after that.
        `WITH ${doomed}, gone AS (
           DELETE FROM ${table} USING (SELECT set_config('${rule.lift}', 'on', true) AS flag) AS lifted
           WHERE lifted.flag = 'on' AND ctid IN (SELECT ctid FROM doomed) RETURNING 1
         ), counted AS MATERIALIZED (SELECT count(*) AS n FROM gone)
         SELECT n, set_config('${rule.lift}', 'off', true) FROM counted`;
  let rows = 0;
  for (let batch = 0; batch < (options.maxBatches ?? 20); batch += 1) {
    if (options.signal?.aborted === true) return { table, rows, status: "more" };
    // Oldest first, skipping rows another session holds, so two janitors
    // pruning at once split the work instead of waiting on each other.
    const result = await db.query(statement, [cutoff, batchSize]);
    const deleted = rule.lift === undefined ? (result.rowCount ?? 0) : countIn(result.rows);
    rows += deleted;
    if (deleted < batchSize) return ended(rows, "done");
  }
  return ended(rows, "more");
}

/**
 * Applies every rule once. A rule that fails (or whose table is not part of
 * this installation) is reported and does not stop the others. Idempotent
 * and safe to run concurrently from several hosts.
 *
 * @throws {TypeError} for a rule whose identifiers are not plain lowercase
 *   names or whose limit is not a positive number: a bad rule must not run.
 */
export async function runRetention(
  db: Queryable,
  rules: readonly RetentionRule[],
  options: RetentionOptions = {},
): Promise<RetentionResult[]> {
  for (const rule of rules) {
    if (
      !IDENTIFIER.test(rule.table) ||
      !IDENTIFIER.test(rule.timeColumn) ||
      (rule.lift !== undefined && !SETTING.test(rule.lift))
    ) {
      throw new TypeError(`retention rule for ${rule.table} has an invalid identifier`);
    }
    if (rule.keepDays !== null && !(Number.isFinite(rule.keepDays) && rule.keepDays > 0)) {
      throw new TypeError(`retention for ${rule.table} must be a positive number of days or null`);
    }
  }
  const results: RetentionResult[] = [];
  for (const rule of rules) {
    let result: RetentionResult;
    if (rule.keepDays === null) {
      result = { table: rule.table, rows: 0, status: "off" };
    } else {
      try {
        result = await prune(db, { ...rule, keepDays: rule.keepDays }, options);
      } catch (error) {
        const code = sqlState(error);
        result = {
          table: rule.table,
          rows: 0,
          status: code === UNDEFINED_TABLE ? "skipped" : "failed",
          error: error instanceof Error ? error.message : String(error),
          code: code ?? (error instanceof Error ? error.name : "unknown"),
        };
      }
    }
    results.push(result);
    options.log?.event("retention.table", {
      table: result.table,
      rows: result.rows,
      status: result.status,
      dryRun: options.dryRun === true,
      ...(result.kept === undefined ? {} : { kept: result.kept }),
      ...(result.code === undefined ? {} : { code: result.code }),
    });
  }
  return results;
}

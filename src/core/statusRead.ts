import type { Db, Queryable } from "./db.js";
import { HOUSEKEEPING, STATUS_STATES, statusOf } from "./status.js";
import type { CommandWords, Status, StatusFacts, StatusState } from "./status.js";
import { PRESENCE_ALIVE_MS } from "./workerPresence.js";
import { readIssueStatuses } from "./issueStatusRead.js";
import { readWorkRuns } from "./workRuns.js";
import type { StatusHealth } from "./statusHealth.js";
import type { WorkUsage } from "./workRuns.js";
import { formatIssueThreadKey } from "../util/threadKey.js";
import type { IssueStatusEntry, SeenRepos } from "./issueStatusRead.js";
import type { IssueCommandWords, IssueStatusState } from "./issueStatus.js";

/** The kinds of the pipeline's effects that a status rests on. Given by the caller, because core does not know them. */
export interface StatusEffects {
  /** The mark that a stop was announced at a head. */
  readonly terminal: string;
  readonly merge: string;
  readonly fixPush: string;
  /** The record of an `on` that did not count. */
  readonly onRefused: string;
  /** The place in the merge line, with the number of the pull request in front. */
  readonly line: string;
  /** The key in an effect's detail that marks a row of shadow mode. */
  readonly shadowFlag: string;
}

/** Which pull requests to read. */
export interface StatusFilter {
  /**
   * The repositories the asker may see, applied in the SQL.
   * With a list, only pull requests that are opted in, switched off or merged by Hail are
   * found: anything else looks like one that does not exist. Null: the
   * operator, who may see all.
   */
  readonly repos: SeenRepos | null;
  /** Only this repository of those, in any letter case. */
  readonly repo?: string;
  /** One pull request by its thread key, whatever its state. Omitted: the open ones that are opted in or switched off. */
  readonly threadKey?: string;
  /** One issue by its repository and number, whatever its state. Omitted: the unfinished ones and those that stopped lately. */
  readonly issue?: { readonly repo: string; readonly number: number; readonly forge?: string };
}

/** One pull request with its facts. */
export interface StatusEntry {
  readonly facts: StatusFacts;
  readonly status: Status;
}

/** The worker processes of the installation, all together. No name of a machine. */
export interface WorkersSeen {
  /** How many are running. */
  readonly running: number;
  /** Whether one of those can run an AI agent. */
  readonly withAgent: boolean;
  /** The last sign of any of them, also of one that is gone; null when none has ever signed in. */
  readonly lastSign: Date | null;
  /** Whether the one seen last ended cleanly, and did not just fall silent. */
  readonly stoppedCleanly: boolean;
  /** The version of each worker that is alive, oldest first. Empty when none is. */
  readonly versions: readonly string[];
}

/** The answer, all of it from one moment. */
export interface StatusList {
  /** The time of the database at which everything was read. */
  readonly readAt: Date;
  /** Those that need somebody first; within a state the longest first. */
  readonly entries: readonly StatusEntry[];
  /** All that match, also those over {@link MAX_READ}, which are in no other number. */
  readonly total: number;
  /** How many are in each state; a state with none is absent. */
  readonly counts: ReadonlyMap<StatusState, number>;
  readonly workers: WorkersSeen;
  /** The issues that Hail plans and builds, from the same moment; those that need somebody first. */
  readonly issues: readonly IssueStatusEntry[];
  /** All that match, also those over `MAX_ISSUE_READ`. */
  readonly issueTotal: number;
  readonly issueCounts: ReadonlyMap<IssueStatusState, number>;
  /** By thread key: what was run for each entry. */
  readonly work: ReadonlyMap<string, WorkUsage>;
  /** Null: nobody asked. */
  readonly health: StatusHealth | null;
}

/** The most pull requests one answer reads. */
export const MAX_READ = 1_000;

/** Hail's own word for a condition, or else its name: a detail can also be a sentence with text of others. */
const GATE_CODES = `ARRAY(
  SELECT CASE WHEN b->>'detail' ~ '^[a-z][a-z0-9-]{0,79}$' THEN b->>'detail' ELSE b->>'id' END
    FROM jsonb_array_elements(
      CASE WHEN jsonb_typeof(g.outcome->'blockers') = 'array' THEN g.outcome->'blockers' ELSE '[]' END) b)`;

const reasonsOf = (list: string): string =>
  `ARRAY(SELECT r->>'reason' FROM jsonb_array_elements(d.detail->'${list}') r)`;

const FOR_REAL = `e.thread_key = t.thread_key AND e.state = 'confirmed' AND COALESCE(e.detail->>$7, '') <> 'true'`;
const MERGED = `${FOR_REAL} AND e.kind = $5 AND e.detail->>'state' = 'merged'`;

/**
 * The pull requests that a person switched off with a comment, one row each:
 * a stop on record, or the `off` that consent by command keeps. Not one that a
 * later opt-in answered, as consent itself reads it: a stop only by an opt-in
 * whose time the code host stated.
 */
const SWITCHED_OFF = `
SELECT s.thread_key, min(s.said_at) AS since, min(COALESCE(s.said_at, s.noted_at)) AS noted_at,
    bool_and(s.by_known) AS by_known
  FROM (SELECT h.thread_key, h.said_at, h.placed_at AS noted_at, h.placed_by_id <> '' AS by_known
          FROM hold h WHERE h.lifted_at IS NULL AND starts_with(h.id, 'stop:')
           AND NOT EXISTS (SELECT 1 FROM opt_in a WHERE a.thread_key = h.thread_key
                             AND a.at_stated AND a.opted_in_at > h.said_at)
        UNION ALL
        SELECT c.thread_key, c.commented_at, c.commented_at, true
          FROM command_consent c WHERE c.state = 'off'
           AND NOT EXISTS (SELECT 1 FROM command_consent n WHERE n.thread_key = c.thread_key
                             AND n.updated_at > c.updated_at)
           AND NOT EXISTS (SELECT 1 FROM opt_in a WHERE a.thread_key = c.thread_key
                             AND a.shadow = c.shadow AND a.opted_in_at > c.commented_at)) s
 GROUP BY s.thread_key`;

/**
 * How many open pull requests have been switched off for longer than
 * `seconds`. The same ones that {@link readStatus} calls `off`.
 */
export async function countLongOff(db: Pick<Db, "query">, seconds: number): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM (${SWITCHED_OFF}) f
       JOIN thread t ON t.thread_key = f.thread_key AND t.closed_at IS NULL
      WHERE f.noted_at < now() - make_interval(secs => $1)`,
    [seconds],
  );
  return rows[0]?.count ?? 0;
}

/**
 * One row per pull request. `$1` repositories, `$2` thread key, `$3` most
 * rows, `$4` to `$7` {@link StatusEffects}, `$8` one repository, `$9`
 * {@link HOUSEKEEPING}, `$10` the kind of a refused `on`, `$11` that of a place in the merge line; the jobs are ranked as `jobRank` does. The names in the JSON are those of
 * {@link StatusFacts}; its times are told by {@link DATES}.
 */
const READ = `
SELECT (count(*) OVER ())::int AS total, jsonb_build_object(
    'threadKey', t.thread_key, 'repo', t.repo, 'number', t.pr, 'head', t.head_sha,
    'order', CASE WHEN t.order_kind IS NOT NULL THEN jsonb_build_object('kind', t.order_kind, 'position', t.order_position) END,
    'closedAt', t.closed_at, 'shadow', o.shadow, 'optedInAt', o.opted_in_at,
    'path', (SELECT COALESCE(jsonb_agg(jsonb_build_object('step', p.step, 'at', p.at) ORDER BY p.at DESC), '[]')
      FROM (SELECT * FROM (
        SELECT 'opted-in'::text AS step, oi.opted_in_at AS at FROM opt_in oi
          WHERE oi.thread_key = t.thread_key AND oi.shadow = o.shadow
        UNION ALL SELECT CASE v.verdict WHEN 'pass' THEN 'review-passed' ELSE 'changes-requested' END, v.recorded_at
          FROM verdict v WHERE v.thread_key = t.thread_key AND v.shadow = o.shadow AND v.verdict IN ('pass', 'changes')
        UNION ALL SELECT 'merged', e.updated_at FROM effect e
          WHERE ${MERGED} AND e.kind = $5
        UNION ALL SELECT 'closed', t.closed_at WHERE t.closed_at IS NOT NULL
      ) every_step ORDER BY at DESC LIMIT 20) p),
    'job', (SELECT jsonb_build_object('kind', j.kind, 'claimed', j.state = 'claimed',
        'since', CASE j.state WHEN 'claimed' THEN j.claimed_at ELSE j.created_at END,
        'dueAt', j.available_at, 'lastSign', j.heartbeat_at, 'waitReason', j.wait_reason)
      FROM job j WHERE j.thread_key = t.thread_key AND j.state IN ('queued', 'claimed')
      ORDER BY CASE WHEN j.kind = ANY ($9) THEN 2 WHEN starts_with(j.kind, 'run.') THEN 0 ELSE 1 END,
        j.state, j.available_at, j.id LIMIT 1),
    'agent', (SELECT jsonb_build_object('startedAt', a.started_at, 'lastOutputAt', a.last_activity_at,
        'idleLimitMs', a.idle_limit_ms, 'tool', CASE WHEN a.tool IS NOT NULL AND a.tool_since IS NOT NULL
          THEN jsonb_build_object('name', a.tool, 'since', a.tool_since) END)
      FROM agent_run a JOIN job j ON j.id::text = a.job_id AND j.state = 'claimed'
      WHERE a.thread_key = t.thread_key AND a.finished_at IS NULL
      ORDER BY a.started_at DESC LIMIT 1),
    'wait', (SELECT jsonb_build_object('reason', w.reason, 'since', w.created_at, 'until', w.expires_at,
        'front', CASE WHEN w.reason = 'merge-turn' THEN (SELECT jsonb_build_object(
            'number', e.detail->'front', 'shared', e.detail->'shared' = 'true')
          FROM effect e WHERE e.thread_key = t.thread_key AND e.kind = $11
            AND jsonb_typeof(e.detail->'front') = 'number' LIMIT 1) END)
      FROM thread_wait w WHERE w.thread_key = t.thread_key
      ORDER BY COALESCE(w.expires_at <= now(), false), w.expires_at NULLS LAST LIMIT 1),
    'stop', (SELECT jsonb_build_object('reason', COALESCE(e.detail->>'reason', ''), 'at', e.updated_at,
        'retryLimit', e.detail->>'retryLimit',
        'retryAtCeiling', COALESCE(e.detail->>'retryAtCeiling' = 'true', false),
        'extendedAt', (SELECT max(l.granted_at) FROM limit_grant l
          WHERE l.thread_key = t.thread_key AND l.shadow = o.shadow AND l.head = t.head_sha))
      FROM effect e WHERE e.thread_key = t.thread_key AND e.kind = $4 AND e.state = 'confirmed'
        AND e.head = t.head_sha AND COALESCE(e.detail->>$7 = 'true', false) = o.shadow
      ORDER BY e.updated_at DESC LIMIT 1),
    'gate', (SELECT jsonb_build_object('head', g.payload->>'headSha', 'at', g.finished_at,
        'reasons', CASE WHEN cardinality(${GATE_CODES}) > 0 THEN ${GATE_CODES}
                        WHEN g.outcome->>'reason' = 'gate-pass' THEN '{}'
                        ELSE array_remove(ARRAY[g.outcome->>'reason'], NULL) END)
      FROM job g WHERE g.thread_key = t.thread_key AND g.kind = 'run.merge' AND NOT o.shadow
        AND g.state = 'done' AND g.outcome->>'kind' = 'done'
      ORDER BY g.finished_at DESC, g.id DESC LIMIT 1),
    'decision', (SELECT jsonb_build_object('outcome', d.outcome, 'at', d.decided_at,
        'because', ${reasonsOf("because")}, 'onlyIf', ${reasonsOf("onlyIf")})
      FROM shadow_decision d
      WHERE d.thread_key = t.thread_key AND d.head_sha = t.head_sha AND o.shadow),
    'lastJob', (SELECT jsonb_build_object('reason', l.outcome->>'reason', 'at', l.finished_at)
      FROM job l WHERE l.thread_key = t.thread_key AND l.state IN ('done', 'failed')
        AND l.kind NOT IN ('run.notice', 'run.cleanup-workspace', 'run.review-check')
      ORDER BY l.finished_at DESC, l.id DESC LIMIT 1),
    'holds', (SELECT jsonb_build_object('count', count(*), 'since', min(h.placed_at))
      FROM hold h WHERE h.thread_key = t.thread_key AND h.lifted_at IS NULL
        AND NOT starts_with(h.id, 'stop:') HAVING count(*) > 0),
    'off', CASE WHEN f.thread_key IS NOT NULL THEN
      jsonb_build_object('since', f.since, 'notedAt', f.noted_at, 'byKnown', f.by_known,
        'refusedOn', (SELECT jsonb_build_object('reason', COALESCE(e.detail->>'reason', ''), 'at', e.updated_at)
          FROM effect e WHERE e.thread_key = t.thread_key AND e.kind = $10 AND e.updated_at >= f.noted_at
          ORDER BY e.updated_at DESC LIMIT 1)) END,
    'reviews', COALESCE((SELECT jsonb_agg(to_jsonb(v)) FROM (
        SELECT DISTINCT ON (source) source, verdict, head_sha AS head, recorded_at AS at FROM verdict
        WHERE thread_key = t.thread_key AND shadow = o.shadow ORDER BY source, seq DESC) v), '[]'),
    'done', COALESCE((SELECT jsonb_agg(jsonb_build_object('head', e.head, 'at', e.updated_at,
          'what', CASE e.kind WHEN $5 THEN 'merged' ELSE 'fix-pushed' END) ORDER BY e.updated_at DESC)
        FROM effect e WHERE (${MERGED}) OR (${FOR_REAL} AND e.kind = $6)), '[]'),
    'polled', (SELECT jsonb_build_object('at', p.updated_at, 'state', p.cursor#>>ARRAY['prs', t.pr::text, 'state'])
      FROM poll_cursor p WHERE p.repo_key = t.repo || CASE t.forge WHEN '' THEN '' ELSE '@' || t.forge END)
  )::text AS facts
FROM thread t
LEFT JOIN LATERAL (SELECT shadow, opted_in_at FROM opt_in WHERE opt_in.thread_key = t.thread_key
  ORDER BY created_at DESC, shadow LIMIT 1) o ON true
LEFT JOIN (${SWITCHED_OFF}) f ON f.thread_key = t.thread_key
WHERE ($1::text[] IS NULL OR (lower(t.repo) || CASE t.forge WHEN '' THEN '' ELSE '@' || t.forge END = ANY ($1)
       AND (o.shadow IS NOT NULL OR f.thread_key IS NOT NULL OR EXISTS (SELECT 1 FROM effect e WHERE ${MERGED}))))
  AND ($8::text IS NULL OR lower(t.repo) = lower($8))
  AND CASE WHEN $2::text IS NULL THEN t.closed_at IS NULL AND (o.shadow IS NOT NULL OR f.thread_key IS NOT NULL)
           ELSE lower(t.thread_key) = lower($2) END
ORDER BY t.updated_at DESC, t.thread_key LIMIT $3`;

/** One row, also over an empty table. `alive` is that of `PgWorkerPresenceStore`; `$1` is its limit. */
const WORKERS = `
WITH w AS (SELECT capabilities, version, started_at, last_seen_at, ended_at, ended_at IS NULL
    AND last_seen_at > now() - $1::double precision * interval '1 millisecond' AS alive FROM worker_presence)
SELECT (count(*) FILTER (WHERE alive))::int AS running,
  COALESCE(bool_or(alive AND 'agent' = ANY (capabilities)), false) AS "withAgent",
  max(last_seen_at) AS "lastSign",
  COALESCE((SELECT ended_at IS NOT NULL FROM w ORDER BY last_seen_at DESC LIMIT 1), false) AS "stoppedCleanly",
  COALESCE((SELECT jsonb_agg(version ORDER BY started_at, version) FROM w WHERE alive), '[]'::jsonb) AS versions
FROM w`;

/** The keys of {@link StatusFacts} that hold a time. */
const DATES = /^(?:\w+At|at|since|until|lastSign)$/u;

/** Versions as stored. Anything that is not a list of strings counts as none, so a strange row cannot crash the answer. */
function versionsOf(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

const revive = (key: string, value: unknown): unknown =>
  DATES.test(key) && typeof value === "string" ? new Date(value) : value;

/** What one filter found, before it is judged. */
interface Found {
  readonly rows: readonly { readonly total: number; readonly facts: string }[];
  readonly readAt: Date;
  readonly issues: readonly IssueStatusEntry[];
  readonly issueTotal: number;
  readonly workers: WorkersSeen;
  readonly work: ReadonlyMap<string, WorkUsage>;
}

type CommandWordsOf = (repo: string) => CommandWords | null;
type IssueWordsOf = (repo: string) => IssueCommandWords | null;

/** The names of threads: a pull request on the default code host does not name it. */
const keysOf = (repos: SeenRepos | null): string[] | null =>
  repos?.list.map(({ forge, slug }) =>
    forge === repos.defaultForge ? slug.toLowerCase() : `${slug.toLowerCase()}@${forge}`,
  ) ?? null;

async function find(
  tx: Queryable,
  filter: StatusFilter,
  effects: StatusEffects,
  issueWordsOf: IssueWordsOf,
): Promise<Omit<Found, "work">> {
  const clock = await tx.query<{ at: Date }>("SELECT now() AS at");
  const read = await tx.query<{ total: number; facts: string }>(READ, [
    ...[keysOf(filter.repos), filter.threadKey ?? null],
    ...[MAX_READ, effects.terminal, effects.merge, effects.fixPush, effects.shadowFlag],
    ...[filter.repo ?? null, HOUSEKEEPING, effects.onRefused, effects.line],
  ]);
  const seen = await tx.query<Omit<WorkersSeen, "versions"> & { versions: unknown }>(WORKERS, [
    PRESENCE_ALIVE_MS,
  ]);
  const [at, all] = [clock.rows[0]?.at, seen.rows[0]];
  if (at === undefined || all === undefined) throw new Error("status: the database gave no time");
  const { repos, repo, issue } = filter;
  const which = issue ?? (repo === undefined ? {} : { repo });
  const built = await readIssueStatuses(tx, { repos, ...which }, at, issueWordsOf);
  return {
    ...{ rows: read.rows, readAt: at, issues: built.entries, issueTotal: built.total },
    workers: { ...all, versions: versionsOf(all.versions) },
  };
}

/**
 * How the pull requests stand. The one way to ask, for the command line and
 * for anything else that answers a person.
 *
 * Invariants:
 * - It runs in a read-only transaction, so Postgres itself refuses a write,
 *   and everything in one answer is from one moment.
 * - It selects codes, commits, times and counts, never a text of a pull
 *   request, a person, a log or an agent.
 */
export async function readStatus(
  db: Pick<Db, "transaction">,
  filter: StatusFilter,
  effects: StatusEffects,
  /** The command words of a repository by its name; null when nobody can say. */
  wordsOf: CommandWordsOf = () => null,
  /** Issue reply tags for the repository, or the documented defaults. */
  issueWordsOf: IssueWordsOf = () => null,
): Promise<StatusList> {
  const [list] = await readStatuses(db, [filter], effects, wordsOf, issueWordsOf);
  if (list === undefined) throw new Error("status: one filter gives one answer");
  return list;
}

/** {@link readStatus} for several askers, one answer for each and all from one moment. */
export async function readStatuses(
  db: Pick<Db, "transaction">,
  filters: readonly StatusFilter[],
  effects: StatusEffects,
  wordsOf: CommandWordsOf = () => null,
  issueWordsOf: IssueWordsOf = () => null,
  healthOf?: (tx: Queryable) => Promise<StatusHealth>,
): Promise<StatusList[]> {
  const found = await db.transaction(async (tx) => {
    // The first statement of the transaction, as Postgres asks for.
    await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const all: Found[] = [];
    for (const filter of filters) {
      const one = await find(tx, filter, effects, issueWordsOf);
      const keys = [
        ...one.rows.map((row) => (JSON.parse(row.facts) as { threadKey: string }).threadKey),
        ...one.issues.map(({ facts }) =>
          formatIssueThreadKey(facts.forge, facts.repoId, facts.issue),
        ),
      ];
      all.push({ ...one, work: await readWorkRuns(tx, [...new Set(keys)]) });
    }
    const health = healthOf === undefined ? null : await healthOf(tx);
    return all.map((one) => ({ ...one, health }));
  });
  return found.map((one) => judged(one, wordsOf));
}

function judged(
  { rows, readAt, workers, issues, issueTotal, work, health }: Found & Pick<StatusList, "health">,
  wordsOf: CommandWordsOf,
): StatusList {
  const workerRunning = workers.lastSign === null ? null : workers.running > 0;
  const entries = rows.map((row): StatusEntry => {
    // The shape is that of the statement above, which names every key.
    const stored = JSON.parse(row.facts, revive) as Omit<StatusFacts, "workerRunning">;
    const facts = { ...stored, workerRunning };
    return { facts, status: statusOf(facts, readAt, wordsOf(facts.repo)) };
  });
  const rank = ({ status }: StatusEntry): number => STATUS_STATES.indexOf(status.state);
  const since = ({ status }: StatusEntry): number => status.since?.getTime() ?? 0;
  entries.sort((a, b) => rank(a) - rank(b) || since(a) - since(b));
  const counts = new Map<StatusState, number>();
  for (const { status } of entries) counts.set(status.state, (counts.get(status.state) ?? 0) + 1);
  const issueCounts = new Map<IssueStatusState, number>();
  for (const { status } of issues)
    issueCounts.set(status.state, (issueCounts.get(status.state) ?? 0) + 1);
  const total = rows[0]?.total ?? 0;
  return {
    readAt,
    entries,
    total,
    counts,
    workers,
    issues,
    issueTotal,
    issueCounts,
    work,
    health,
  };
}

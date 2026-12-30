import type { Queryable } from "./db.js";
import { ISSUE_STATUS_STATES, issueStatusOf } from "./issueStatus.js";
import type { IssueCommandWords, IssueFacts, IssueStatus } from "./issueStatus.js";

export interface IssueStatusEntry {
  readonly facts: IssueFacts;
  readonly status: IssueStatus;
}

/** Repositories by code host and name: the same name on another code host is another repository. */
export interface SeenRepos {
  /** The code host that the keys of pull requests do not name. */
  readonly defaultForge: string;
  /** Names in any letter case; the id of a code host exactly. */
  readonly list: readonly { readonly forge: string; readonly slug: string }[];
}

export interface IssueReadFilter {
  /** As in `StatusFilter`: the repositories the asker may see. Null: all. */
  readonly repos: SeenRepos | null;
  readonly repo?: string;
  /** One issue, whatever its state. Omitted: the unfinished ones and those that stopped lately. */
  readonly number?: number;
  /** Only this code host. Omitted: every one, as a name can be used on several. */
  readonly forge?: string;
}

/** The most issues one answer reads. */
export const MAX_ISSUE_READ = 1_000;

/**
 * One row per issue. `$1` repositories, `$2` one repository, `$3` one number,
 * `$4` most rows, `$5` one code host. It runs over the tables and over the reader's views, so it
 * may name only columns that both have. The thread key is that of
 * `formatIssueThreadKey`. The names in the JSON are those of
 * {@link IssueFacts}; its times are told by {@link DATES}.
 */
const READ_ISSUES = `
SELECT (count(*) OVER ())::int AS total, jsonb_build_object(
    'forge', b.forge, 'repoId', b.repo_id, 'repo', b.repo, 'issue', b.issue, 'state', b.state, 'reason', b.reason,
    'place', CASE WHEN b.order_kind IS DISTINCT FROM 'not-now' AND (b.state IN ('waiting', 'ready')
        OR (b.state = 'question' AND b.accepted_comment_id IS NOT NULL)) THEN b.place END,
    'order', CASE WHEN b.order_kind IS NOT NULL THEN jsonb_build_object('kind', b.order_kind, 'position', b.order_position) END,
    'hasBuildResult', b.result IS NOT NULL,
    'path', (SELECT COALESCE(jsonb_agg(jsonb_build_object('step', p.step, 'at', p.at) ORDER BY p.at DESC), '[]')
      FROM (SELECT * FROM (
        SELECT 'opted-in'::text AS step, b.opted_at AS at WHERE b.opted_at IS NOT NULL
        UNION ALL SELECT 'planned', p.created_at FROM plan_answer p
          WHERE p.forge = b.forge AND p.repo_id = b.repo_id AND p.issue = b.issue
        UNION ALL SELECT 'built', b.result_at WHERE b.result_at IS NOT NULL
      ) every_step ORDER BY at DESC LIMIT 20) p),
    'optedAt', b.opted_at, 'updatedAt', b.updated_at, 'nextTryAt', b.next_try_at,
    'questionAt', b.question_at, 'planNumber', b.plan_number, 'pullNumber', b.pull_number,
    'parentIssue', b.parent_issue, 'part', b.part, 'waitsFor', b.waits_for,
    'attempts', b.attempts, 'round', b.round, 'held', b.held IS NOT NULL,
    'parts', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'number', p->'number', 'issue', p->'issue', 'done', p->'done' = 'true') ORDER BY p->'number')
        FROM jsonb_array_elements(b.parts) p WHERE p->'round' = to_jsonb(b.round)), '[]'),
    'job', (SELECT jsonb_build_object('claimed', j.state = 'claimed',
        'since', CASE j.state WHEN 'claimed' THEN j.claimed_at ELSE j.created_at END,
        'dueAt', j.available_at, 'lastSign', j.heartbeat_at, 'waitReason', j.wait_reason)
      FROM job j WHERE j.thread_key = k.key AND j.state IN ('queued', 'claimed')
      ORDER BY j.state, j.available_at, j.id LIMIT 1),
    'agent', (SELECT jsonb_build_object('startedAt', a.started_at, 'lastOutputAt', a.last_activity_at,
        'idleLimitMs', a.idle_limit_ms, 'tool', CASE WHEN a.tool IS NOT NULL AND a.tool_since IS NOT NULL
          THEN jsonb_build_object('name', a.tool, 'since', a.tool_since) END)
      FROM agent_run a JOIN job j ON j.id::text = a.job_id AND j.state = 'claimed'
      WHERE a.thread_key = k.key AND a.finished_at IS NULL
      ORDER BY a.started_at DESC LIMIT 1)
  )::text AS facts
FROM build_item b
CROSS JOIN LATERAL (SELECT 'issue:' || b.forge || '@' || b.repo_id || '#' || b.issue AS key) k
WHERE ($1::text[] IS NULL OR lower(b.repo) || '@' || b.forge = ANY ($1))
  AND ($2::text IS NULL OR lower(b.repo) = lower($2))
  AND ($5::text IS NULL OR b.forge = $5)
  AND CASE WHEN $3::integer IS NOT NULL THEN b.issue = $3
           ELSE b.state <> 'done' AND (b.state <> 'stopped' OR b.updated_at >= now() - interval '7 days') END
ORDER BY b.held IS NULL AND b.state NOT IN ('question', 'stopped'), b.updated_at DESC, b.repo, b.issue
LIMIT $4`;

/** The keys of {@link IssueFacts} that hold a time. */
const DATES = /^(?:\w+At|at|since|lastSign)$/u;
const revive = (key: string, value: unknown): unknown =>
  DATES.test(key) && typeof value === "string" ? new Date(value) : value;

/**
 * How the issues stand that Hail plans and builds.
 *
 * Invariant: it reads inside the transaction it is given, so that issues and
 * pull requests in one answer are from one moment, and it selects codes,
 * numbers and times, never a text, a plan or a person.
 */
export async function readIssueStatuses(
  tx: Queryable,
  filter: IssueReadFilter,
  readAt: Date,
  wordsOf: (repo: string) => IssueCommandWords | null = () => null,
): Promise<{ readonly entries: readonly IssueStatusEntry[]; readonly total: number }> {
  const { rows } = await tx.query<{ total: number; facts: string }>(READ_ISSUES, [
    ...[
      filter.repos?.list.map(({ forge, slug }) => `${slug.toLowerCase()}@${forge}`) ?? null,
      filter.repo ?? null,
    ],
    ...[filter.number ?? null, MAX_ISSUE_READ, filter.forge ?? null],
  ]);
  const entries = rows.map((row): IssueStatusEntry => {
    // The shape is that of the statement above, which names every key.
    const facts = JSON.parse(row.facts, revive) as IssueFacts;
    return { facts, status: issueStatusOf(facts, readAt, wordsOf(facts.repo) ?? undefined) };
  });
  const rank = ({ status }: IssueStatusEntry): number => ISSUE_STATUS_STATES.indexOf(status.state);
  const since = ({ status }: IssueStatusEntry): number => status.since?.getTime() ?? 0;
  entries.sort((a, b) => rank(a) - rank(b) || since(a) - since(b));
  return { entries, total: rows[0]?.total ?? 0 };
}

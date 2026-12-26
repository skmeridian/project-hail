import type { Db } from "./db.js";
import type { ShadowOutcome, ShadowReason, StoredShadowDecision } from "./shadowDecisions.js";

/**
 * What is due for a pull request whose current head has no decision.
 *
 * - `job`: a queued job will go on with it. `paused` when it waits
 *   for agents that are paused; `at` is then when it looks again.
 * - `running`: a worker took a job. It is `silent` when the worker has given
 *   no sign of life for a while; the job is taken back when its lease is over.
 * - `wait`: it waits, at the latest until a time.
 * - `overdue`: its wait is over, and nobody has taken it up again.
 * - `ended`: it left Hail (closed, or no longer opted in), so nothing more will come.
 *   `detail`, when present, is the consent reason the last job stored.
 * - `nothing`: none of these. That is a fault: nobody will go on with it.
 */
export type Due =
  | { readonly kind: "job"; readonly job: string; readonly at: Date; readonly paused?: true }
  | {
      readonly kind: "running";
      readonly job: string;
      readonly since: Date;
      readonly lastSign: Date;
      readonly silent: boolean;
    }
  | { readonly kind: "wait" | "overdue"; readonly reason: string; readonly until: Date | null }
  | {
      readonly kind: "ended";
      readonly reason: string;
      /** The consent reason the last job stored. Only when `reason` is `no-consent`. */
      readonly detail?: string;
    }
  | { readonly kind: "nothing"; readonly lastJob: string | null };

/** One pull request that Hail took up in shadow mode. */
export interface ShadowListEntry {
  readonly threadKey: string;
  readonly repo: string;
  readonly number: number;
  /** The newest head Hail has seen, or null when it recorded none. */
  readonly currentHead: string | null;
  /** Since when it has been closed or merged, as Hail last read it; null: open, or nobody saw it closed. */
  readonly closedAt: Date | null;
  /** The decision at the current head, or null when there is none yet. */
  readonly decision: StoredShadowDecision | null;
  /**
   * The newest decision at another head, when the current one has none or is
   * not known. It says nothing about the current head.
   */
  readonly outdated: StoredShadowDecision | null;
  /** Null when the current head has its decision. */
  readonly due: Due | null;
}

/** Which pull requests to list. */
export interface ShadowListFilter {
  /** Counts from the decision or from the last change Hail stored about the pull request, whichever is later. */
  readonly since: Date;
  /** The time now, for what is over and who is silent. */
  readonly now: Date;
  /** In any letter case. */
  readonly repo?: string;
  /** Only this pull request. */
  readonly threadKey?: string;
  /** Only those whose decision at the current head has this outcome. */
  readonly outcome?: ShadowOutcome;
  /** True: only those whose current head has no decision. */
  readonly missing?: boolean;
  /** The most entries to return. */
  readonly limit: number;
}

/**
 * The entries, and what all pull requests of the repository and time come to.
 * The counts leave the filters by outcome and by missing decision aside, so
 * that a 0 is a true total.
 */
export interface ShadowList {
  readonly entries: readonly ShadowListEntry[];
  readonly total: number;
  /** Those that the filters find, whether listed or left out by the limit. */
  readonly matching: number;
  /** By the decision at the current head. */
  readonly outcomes: Readonly<Record<ShadowOutcome, number>>;
  /** Decided at an earlier head only. */
  readonly outdated: number;
  /** Decided, but Hail has no current head on record to compare the decision with. */
  readonly headUnknown: number;
  /** Never decided. */
  readonly undecidedYet: number;
  /** Of the last three, those nobody goes on with: nothing is due, or a wait is over and was not taken up. */
  readonly stuck: number;
}

/** Reasons a last job gives for a pull request that left Hail. */
const LEFT: readonly string[] = ["no-consent", "not-open", "pr-not-open", "pr-closed", "pr-gone"];

interface Row {
  /** Null in the one row of counts that comes without a match. */
  readonly thread_key: string | null;
  readonly repo: string;
  readonly pr: number;
  readonly current_head: string | null;
  readonly closed_at: Date | null;
  readonly head_sha: string | null;
  readonly commit_sha: string;
  readonly outcome: ShadowOutcome;
  readonly detail: {
    readonly because: readonly ShadowReason[];
    readonly onlyIf: readonly ShadowReason[];
    readonly review: StoredShadowDecision["review"];
    readonly external: StoredShadowDecision["external"];
    readonly resolvedByFix: number;
    readonly notice: StoredShadowDecision["notice"];
  };
  readonly first_at: Date;
  readonly decided_at: Date;
  readonly decisions: number;
  readonly job_kind: string | null;
  readonly job_at: Date;
  readonly job_paused: boolean | null;
  readonly job_taken: Date | null;
  readonly job_alive: Date | null;
  readonly job_silent: boolean | null;
  readonly wait_reason: string | null;
  readonly wait_until: Date | null;
  readonly last_kind: string | null;
  readonly last_reason: string | null;
  /** Consent blocker detail of that job, or null when it stored none. */
  readonly last_detail: string | null;
  readonly at_head: boolean;
  readonly due: Due["kind"] | null;
  readonly n_total: number;
  readonly n_matching: number | null;
  readonly n_merge: number;
  readonly n_merge_if: number;
  readonly n_not_merge: number;
  readonly n_undecided: number;
  readonly n_outdated: number;
  readonly n_unknown: number;
  readonly n_none: number;
  readonly n_stuck: number;
}

type Match = Row & { readonly thread_key: string };

/** A closed pull request stays `closed`, even when the last job stored a consent reason. */
function endedDue(row: Match): Due {
  const reason = row.closed_at === null ? (row.last_reason ?? "") : "closed";
  const detail = row.last_detail;
  if (reason === "no-consent" && detail !== null && detail !== "") {
    return { kind: "ended", reason, detail };
  }
  return { kind: "ended", reason };
}

function dueOf(row: Match): Due | null {
  switch (row.due) {
    case null:
      return null;
    case "job":
      return {
        ...{ kind: "job", job: row.job_kind ?? "", at: row.job_at },
        ...(row.job_paused === true ? { paused: true } : {}),
      };
    case "running": {
      const since = row.job_taken ?? row.job_at;
      const silent = row.job_silent === true;
      return {
        ...{ kind: "running", job: row.job_kind ?? "", since },
        ...{ lastSign: row.job_alive ?? since, silent },
      };
    }
    case "wait":
    case "overdue":
      return { kind: row.due, reason: row.wait_reason ?? "", until: row.wait_until };
    case "ended":
      return endedDue(row);
    case "nothing":
      return { kind: "nothing", lastJob: row.last_kind };
  }
}

function decisionOf(row: Match): StoredShadowDecision | null {
  if (row.head_sha === null) return null;
  return {
    ...{ threadKey: row.thread_key, headSha: row.head_sha, commitSha: row.commit_sha },
    ...{ outcome: row.outcome, ...row.detail },
    ...{ firstAt: row.first_at, decidedAt: row.decided_at, decisions: row.decisions },
  };
}

const isMatch = (row: Row): row is Match => row.thread_key !== null;

/**
 * The pull requests with a decision of shadow mode or an opt-in seen in
 * shadow mode, newest first. Reads only, in one statement, so the lines and
 * the counts belong to one moment.
 *
 * Invariant: a decision counts for the current head only. One at an earlier
 * head, or when the current head is not known, is returned and counted apart,
 * and no filter by outcome finds it.
 */
export async function listShadowDecisions(
  db: Pick<Db, "query">,
  filter: ShadowListFilter,
): Promise<ShadowList> {
  const { rows } = await db.query<Row>(
    `WITH seen AS (
       SELECT t.thread_key, t.repo, t.pr, t.head_sha AS current_head, t.closed_at,
              d.head_sha, d.commit_sha, d.outcome, d.detail, d.first_at, d.decided_at, d.decisions,
              j.kind AS job_kind, j.available_at AS job_at, j.paused AS job_paused,
              j.claimed_at AS job_taken, j.heartbeat_at AS job_alive,
              COALESCE(j.heartbeat_at, j.claimed_at) < $7::timestamptz - interval '2 minutes' AS job_silent,
              w.reason AS wait_reason, w.expires_at AS wait_until,
              f.kind AS last_kind, f.outcome->>'reason' AS last_reason,
              (SELECT b->>'detail' FROM jsonb_array_elements(
                 CASE WHEN jsonb_typeof(f.outcome->'blockers') = 'array'
                      THEN f.outcome->'blockers' ELSE '[]' END) b
               WHERE b->>'id' = 'consent' LIMIT 1) AS last_detail,
              h.at_head,
              CASE WHEN h.at_head THEN NULL
                   WHEN t.closed_at IS NOT NULL THEN 'ended'
                   WHEN j.state = 'claimed' THEN 'running'
                   WHEN j.kind IS NOT NULL THEN 'job'
                   WHEN NOT w.over THEN 'wait'
                   WHEN f.outcome->>'reason' = ANY ($3::text[]) THEN 'ended'
                   WHEN w.over THEN 'overdue'
                   ELSE 'nothing' END AS due,
              COALESCE(d.decided_at, t.updated_at) AS newest
         FROM thread t
         LEFT JOIN opt_in o ON o.thread_key = t.thread_key AND o.shadow
         LEFT JOIN LATERAL (
           SELECT * FROM shadow_decision s WHERE s.thread_key = t.thread_key
           ORDER BY (s.head_sha IS NOT DISTINCT FROM t.head_sha) DESC, s.decided_at DESC LIMIT 1
         ) d ON true
         CROSS JOIN LATERAL (
           SELECT COALESCE(d.head_sha = t.head_sha, false) AS at_head
         ) h
         LEFT JOIN LATERAL (
           SELECT kind, state, available_at, claimed_at, heartbeat_at,
                  state = 'queued' AND wait_reason = 'runners-paused' AS paused FROM job
           WHERE job.thread_key = t.thread_key AND state IN ('queued', 'claimed')
           ORDER BY state, available_at, id LIMIT 1
         ) j ON true
         LEFT JOIN LATERAL (
           SELECT reason, expires_at, COALESCE(expires_at <= $7::timestamptz, false) AS over FROM thread_wait
           WHERE thread_wait.thread_key = t.thread_key ORDER BY over, expires_at NULLS LAST LIMIT 1
         ) w ON true
         LEFT JOIN LATERAL (
           SELECT kind, outcome FROM job
           WHERE job.thread_key = t.thread_key AND state IN ('done', 'failed')
           ORDER BY finished_at DESC NULLS LAST, id DESC LIMIT 1
         ) f ON true
        WHERE (d.thread_key IS NOT NULL OR o.thread_key IS NOT NULL)
          AND ($2::text IS NULL OR lower(t.repo) = lower($2))
          AND ($8::text IS NULL OR t.thread_key = $8)
          AND GREATEST(d.decided_at, t.updated_at) >= $1
     ), counted AS (
       SELECT count(*)::int AS n_total,
              (count(*) FILTER (WHERE at_head AND outcome = 'would-merge'))::int AS n_merge,
              (count(*) FILTER (WHERE at_head AND outcome = 'would-merge-if'))::int AS n_merge_if,
              (count(*) FILTER (WHERE at_head AND outcome = 'would-not-merge'))::int AS n_not_merge,
              (count(*) FILTER (WHERE at_head AND outcome = 'undecided'))::int AS n_undecided,
              (count(*) FILTER (WHERE NOT at_head AND head_sha IS NOT NULL AND current_head IS NOT NULL))::int AS n_outdated,
              (count(*) FILTER (WHERE head_sha IS NOT NULL AND current_head IS NULL))::int AS n_unknown,
              (count(*) FILTER (WHERE head_sha IS NULL))::int AS n_none,
              (count(*) FILTER (WHERE due IN ('nothing', 'overdue')))::int AS n_stuck
         FROM seen
     ), matching AS (
       SELECT *, (count(*) OVER ())::int AS n_matching FROM seen
        WHERE ($4::text IS NULL OR (at_head AND outcome = $4)) AND NOT ($5::boolean AND at_head)
        ORDER BY newest DESC, thread_key
        LIMIT $6
     )
     SELECT * FROM counted LEFT JOIN matching ON true
      ORDER BY newest DESC, thread_key`,
    [
      ...[filter.since, filter.repo ?? null, LEFT],
      ...[filter.outcome ?? null, filter.missing ?? false, filter.limit, filter.now],
      filter.threadKey ?? null,
    ],
  );
  const [first] = rows;
  return {
    entries: rows.filter(isMatch).map((row) => ({
      ...{ threadKey: row.thread_key, repo: row.repo, number: row.pr },
      ...{ currentHead: row.current_head, closedAt: row.closed_at },
      decision: row.at_head ? decisionOf(row) : null,
      outdated: row.at_head ? null : decisionOf(row),
      due: dueOf(row),
    })),
    total: first?.n_total ?? 0,
    matching: first?.n_matching ?? 0,
    outcomes: {
      "would-merge": first?.n_merge ?? 0,
      "would-merge-if": first?.n_merge_if ?? 0,
      "would-not-merge": first?.n_not_merge ?? 0,
      undecided: first?.n_undecided ?? 0,
    },
    outdated: first?.n_outdated ?? 0,
    headUnknown: first?.n_unknown ?? 0,
    undecidedYet: first?.n_none ?? 0,
    stuck: first?.n_stuck ?? 0,
  };
}

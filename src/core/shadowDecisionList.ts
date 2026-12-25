import type { Db } from "./db.js";
import type { ShadowOutcome, ShadowReason, StoredShadowDecision } from "./shadowDecisions.js";

/**
 * What is due for a pull request whose current head has no decision.
 *
 * - `job`: a queued or running job will go on with it.
 * - `wait`: it waits, at the latest until a time.
 * - `ended`: it left Hail (closed, or no longer opted in), so nothing will come.
 * - `nothing`: none of these. That is a fault: nobody will go on with it.
 */
export type Due =
  | { readonly kind: "job"; readonly job: string; readonly at: Date }
  | { readonly kind: "wait"; readonly reason: string; readonly until: Date | null }
  | { readonly kind: "ended"; readonly reason: string }
  | { readonly kind: "nothing"; readonly lastJob: string | null };

/** One pull request that Hail took up in shadow mode. */
export interface ShadowListEntry {
  readonly threadKey: string;
  readonly repo: string;
  readonly number: number;
  /** The newest head Hail has seen, or null when it recorded none. */
  readonly currentHead: string | null;
  /** The decision at the current head, else the newest one at an earlier head, else null. */
  readonly decision: StoredShadowDecision | null;
  /** Null when the current head has its decision. */
  readonly due: Due | null;
}

/** Reasons a last job gives for a pull request that left Hail. */
const LEFT: readonly string[] = ["no-consent", "not-open", "pr-not-open", "pr-closed", "pr-gone"];

interface Row {
  readonly thread_key: string;
  readonly repo: string;
  readonly pr: number;
  readonly current_head: string | null;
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
  readonly wait_reason: string | null;
  readonly wait_until: Date | null;
  readonly last_kind: string | null;
  readonly last_reason: string | null;
}

function dueOf(row: Row): Due | null {
  if (row.head_sha !== null && (row.current_head ?? row.head_sha) === row.head_sha) return null;
  if (row.job_kind !== null) return { kind: "job", job: row.job_kind, at: row.job_at };
  if (row.wait_reason !== null) {
    return { kind: "wait", reason: row.wait_reason, until: row.wait_until };
  }
  if (row.last_reason !== null && LEFT.includes(row.last_reason)) {
    return { kind: "ended", reason: row.last_reason };
  }
  return { kind: "nothing", lastJob: row.last_kind };
}

/**
 * Every pull request with a decision of shadow mode or an opt-in seen in
 * shadow mode, newest first. Reads only, in one statement, so the parts of a
 * line belong to one moment.
 *
 * `since` counts from the decision or from the last change Hail stored about
 * the pull request, whichever is later.
 */
export async function listShadowDecisions(
  db: Pick<Db, "query">,
  filter: { readonly since: Date; readonly repo?: string },
): Promise<ShadowListEntry[]> {
  const { rows } = await db.query<Row>(
    `SELECT t.thread_key, t.repo, t.pr, t.head_sha AS current_head,
            d.head_sha, d.commit_sha, d.outcome, d.detail, d.first_at, d.decided_at, d.decisions,
            j.kind AS job_kind, j.available_at AS job_at,
            w.reason AS wait_reason, w.expires_at AS wait_until,
            f.kind AS last_kind, f.outcome->>'reason' AS last_reason
       FROM thread t
       LEFT JOIN opt_in o ON o.thread_key = t.thread_key AND o.shadow
       LEFT JOIN LATERAL (
         SELECT * FROM shadow_decision s WHERE s.thread_key = t.thread_key
         ORDER BY (s.head_sha IS NOT DISTINCT FROM t.head_sha) DESC, s.decided_at DESC LIMIT 1
       ) d ON true
       LEFT JOIN LATERAL (
         SELECT kind, available_at FROM job
         WHERE job.thread_key = t.thread_key AND state IN ('queued', 'claimed')
         ORDER BY state, available_at, id LIMIT 1
       ) j ON true
       LEFT JOIN LATERAL (
         SELECT reason, expires_at FROM thread_wait
         WHERE thread_wait.thread_key = t.thread_key ORDER BY expires_at NULLS LAST LIMIT 1
       ) w ON true
       LEFT JOIN LATERAL (
         SELECT kind, outcome FROM job
         WHERE job.thread_key = t.thread_key AND state IN ('done', 'failed')
         ORDER BY finished_at DESC NULLS LAST, id DESC LIMIT 1
       ) f ON true
      WHERE (d.thread_key IS NOT NULL OR o.thread_key IS NOT NULL)
        AND ($2::text IS NULL OR lower(t.repo) = lower($2))
        AND GREATEST(d.decided_at, t.updated_at) >= $1
      ORDER BY COALESCE(d.decided_at, t.updated_at) DESC, t.thread_key`,
    [filter.since, filter.repo ?? null],
  );
  return rows.map((row) => ({
    ...{ threadKey: row.thread_key, repo: row.repo, number: row.pr },
    currentHead: row.current_head,
    decision:
      row.head_sha === null
        ? null
        : {
            ...{ threadKey: row.thread_key, headSha: row.head_sha, commitSha: row.commit_sha },
            ...{ outcome: row.outcome, ...row.detail },
            ...{ firstAt: row.first_at, decidedAt: row.decided_at, decisions: row.decisions },
          },
    due: dueOf(row),
  }));
}

import type { Queryable, SqlParam } from "./db.js";
import { JOB_COLUMNS } from "./jobRow.js";
import type { JobRow } from "./jobRow.js";
import { CLAIM_COUNTER, SCOPE_HEAD } from "./queueSql.js";
import { JOB_KINDS, claimLane } from "./types.js";
import type { ClaimLimits, JobKind } from "./types.js";

/**
 * Taken first in every claim transaction, so claims run one after another.
 * Whose turn it is can only be decided on what every earlier claim left
 * behind: two claimers that look at the same moment would both serve the same
 * repository. A claim holds the lock for a few milliseconds and does no other
 * work under it. A claimer whose connection stalls inside the transaction is
 * cut off by the timeout, so it cannot stop the others for long.
 *
 * The lock is per schema, so two installations in one database do not wait
 * for each other. A worker of a previous version does not take it; during an
 * upgrade the order of claims is then approximate, and nothing else is.
 */
const TAKE_CLAIM_LOCK = `
  SET LOCAL idle_in_transaction_session_timeout = '10s';
  SELECT pg_advisory_xact_lock(hashtextextended('hail.claim:' || current_schema(), 0))`;

/** The lanes a limit applies to, as rows of (kind, lane). Our own constants, so they are written into the statement. */
const LIMITED_KINDS = JOB_KINDS.filter((kind) => claimLane(kind) !== "short")
  .map((kind) => `('${kind}', '${claimLane(kind)}')`)
  .join(", ");

/**
 * One claim attempt. Parameters: worker, claimable kinds, the lane of each
 * of those kinds, priority threads, lease token, and the limits or null.
 *
 * Order: the (repository, lane) served longest ago goes first; within it a
 * priority thread, then first in, first out. Priority wins at most every other
 * turn of a repository, so a priority thread that always has work cannot
 * starve the others. The last turn is a row, so the
 * order holds across every worker and survives them all.
 *
 * - `pair` finds the repositories and kinds that have queued jobs by jumping
 *   from one to the next in the `job_queued_repo_kind` index, so its cost
 *   grows with the number of repositories, not with the length of a backlog.
 * - The first job of a kind that is due and whose thread is free is read
 *   from that index, or from `job_queued_due` when many wait for a later time.
 * - `running` counts the claimed jobs of every worker. A lane at its limit
 *   gets no turn, which leaves its jobs where they are in the queue. The
 *   claim lock is what makes the count and the claim one step.
 * - An excluded repository gets no turn either: a claim that must be handed
 *   back would take its turn, and hide the job from the instance that serves
 *   it until the job is due again.
 * - Due is judged by the time this statement started. `now()` is when the
 *   transaction started, before it waited for the claim lock, and would miss
 *   a job queued during that wait.
 * - `SKIP LOCKED` passes over a job that an enqueue is merging into right
 *   now, instead of making every claimer wait for that transaction.
 *
 * The same statement spends one unit of the job's `(thread, head, step)`
 * claim budget and returns the new total as `claims`, so the spend cannot be
 * lost between the claim and a later write: a worker that dies right after
 * claiming has still spent it.
 */
export const CLAIM_SQL = `
  WITH RECURSIVE pair AS (
    (SELECT j.repo_key, j.kind FROM job j
     WHERE j.state = 'queued' ORDER BY j.repo_key, j.kind LIMIT 1)
    UNION ALL
    SELECT following.repo_key, following.kind
    FROM pair CROSS JOIN LATERAL (
      SELECT j.repo_key, j.kind FROM job j
      WHERE j.state = 'queued' AND (j.repo_key, j.kind) > (pair.repo_key, pair.kind)
      ORDER BY j.repo_key, j.kind LIMIT 1
    ) following
  ),
  running AS MATERIALIZED (
    SELECT c.repo_key, l.lane, count(*) AS n
    FROM job c JOIN (VALUES ${LIMITED_KINDS}) AS l(kind, lane) ON l.kind = c.kind
    WHERE c.state = 'claimed'
    GROUP BY c.repo_key, l.lane
  ),
  turn AS (
    SELECT pair.repo_key, allowed.lane, array_agg(pair.kind) AS kinds,
           COALESCE(min(t.served), 0) AS served,
           COALESCE(bool_or(t.priority), false) AS after_priority
    FROM pair
    JOIN unnest($2::text[], $3::text[]) AS allowed(kind, lane) ON allowed.kind = pair.kind
    LEFT JOIN claim_turn t ON t.repo_key = pair.repo_key AND t.lane = allowed.lane
    LEFT JOIN running r ON r.repo_key = pair.repo_key AND r.lane = allowed.lane
    WHERE pair.repo_key <> ALL($7::text[]) AND ($6::jsonb IS NULL OR allowed.lane = 'short' OR (
      COALESCE(r.n, 0) < COALESCE(
        $6::jsonb -> 'perRepo' -> pair.repo_key ->> allowed.lane,
        $6::jsonb -> 'defaultRepo' ->> allowed.lane)::int
      AND (allowed.lane <> 'heavy' OR
        (SELECT COALESCE(sum(a.n), 0) FROM running a WHERE a.lane = 'heavy')
          < ($6::jsonb ->> 'heavyTotal')::int)))
    GROUP BY pair.repo_key, allowed.lane
  ),
  candidate AS (
    SELECT best.id AS candidate_id, o.repo_key AS turn_repo, o.lane AS turn_lane,
           best.urgent AS turn_priority
    FROM (SELECT * FROM turn ORDER BY served, repo_key, lane OFFSET 0) o
    CROSS JOIN LATERAL (
      SELECT found.id, found.urgent AND NOT o.after_priority AS urgent FROM (
        SELECT first_due.id, false AS urgent
        FROM unnest(o.kinds) AS k(kind) CROSS JOIN LATERAL (
          SELECT q.id FROM job q
          WHERE q.state = 'queued' AND q.repo_key = o.repo_key AND q.kind = k.kind
            AND q.available_at <= statement_timestamp()
            AND NOT EXISTS (
              SELECT 1 FROM job c WHERE c.state = 'claimed' AND c.thread_key = q.thread_key)
          ORDER BY q.id LIMIT 1
          FOR UPDATE OF q SKIP LOCKED
        ) first_due
        UNION ALL
        SELECT urgent.id, true FROM (
          SELECT q.id FROM job q
          WHERE q.state = 'queued' AND q.thread_key = ANY($4::text[])
            AND q.repo_key = o.repo_key AND q.kind = ANY(o.kinds)
            AND q.available_at <= statement_timestamp()
            AND NOT EXISTS (
              SELECT 1 FROM job c WHERE c.state = 'claimed' AND c.thread_key = q.thread_key)
          ORDER BY q.id LIMIT 1
          FOR UPDATE OF q SKIP LOCKED
        ) urgent
      ) found
      ORDER BY 2 DESC, found.id LIMIT 1
    ) best
    ORDER BY o.served, o.repo_key, o.lane
    LIMIT 1
  ),
  claimed AS (
    UPDATE job
    SET state = 'claimed', claimed_by = $1, lease_token = $5, claimed_at = clock_timestamp(),
        heartbeat_at = clock_timestamp(), last_activity_at = NULL, attempts = attempts + 1,
        wait_reason = NULL, updated_at = now()
    FROM candidate
    WHERE job.id = candidate.candidate_id
    RETURNING ${JOB_COLUMNS}
  ),
  served AS (
    INSERT INTO claim_turn (repo_key, lane, served, priority)
    SELECT turn_repo, turn_lane, nextval('claim_turn_seq'), turn_priority FROM candidate
    ON CONFLICT (repo_key, lane)
    DO UPDATE SET served = EXCLUDED.served, priority = EXCLUDED.priority
  ),
  spent AS (
    INSERT INTO retry_budget (thread_key, head, step, counter, used)
    SELECT thread_key, ${SCOPE_HEAD}, kind, '${CLAIM_COUNTER}', 1 FROM claimed
    ON CONFLICT (thread_key, head, step, counter)
    DO UPDATE SET used = retry_budget.used + 1, updated_at = now()
    RETURNING used
  )
  SELECT claimed.*, (SELECT used FROM spent) AS claims FROM claimed`;

/** What one claim attempt is made with. */
export interface ClaimAttempt {
  readonly workerId: string;
  /** The kinds this attempt may claim; never empty. */
  readonly kinds: readonly JobKind[];
  readonly priorityThreads: readonly string[];
  readonly token: string;
  readonly limits?: ClaimLimits | undefined;
  readonly excludeRepos: readonly string[];
}

/** The parameters of {@link CLAIM_SQL}. */
export function claimParams(attempt: ClaimAttempt): readonly SqlParam[] {
  return [
    attempt.workerId,
    [...attempt.kinds],
    attempt.kinds.map(claimLane),
    [...attempt.priorityThreads],
    attempt.token,
    attempt.limits === undefined ? null : JSON.stringify(attempt.limits),
    [...attempt.excludeRepos],
  ];
}

/** Claims the next job. Must run in a transaction of its own: the claim lock is held until it ends. */
export async function claimNext(tx: Queryable, attempt: ClaimAttempt): Promise<JobRow | null> {
  // Without parameters both statements travel in one message.
  await tx.query(TAKE_CLAIM_LOCK);
  const claimed = await tx.query<JobRow>(CLAIM_SQL, claimParams(attempt));
  return claimed.rows[0] ?? null;
}

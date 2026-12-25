import type { Queryable } from "./db.js";
import { JOB_COLUMNS, rowToJob } from "./jobRow.js";
import type { JobRow } from "./jobRow.js";
import { JOB_KINDS, JOB_NEEDS } from "./types.js";
import type { Job } from "./types.js";

/** The kinds that a worker with short capabilities never claims. Derived from the needs of each kind. */
const NEEDING_KINDS = JOB_KINDS.filter((kind) => JOB_NEEDS[kind].length > 0);
/** The steps of the loop among them that no other wait bounds: the gate bounds the wait for a scan. */
const WATCHED_KINDS = NEEDING_KINDS.filter(
  (kind) => kind !== "run.scan" && kind !== "run.cleanup-workspace",
);

/** How many notice jobs one step gets at most, when each of them fails for good. */
const MAX_ANNOUNCEMENTS = 3;

/** What {@link readUnstartedSteps} found. */
export interface UnstartedSteps {
  /** Steps nobody ever started, due since before `cutoff` and not announced, oldest first. */
  readonly steps: readonly Job[];
  /** Threads for which a worker with more than short capabilities ran something since `cutoff`. */
  readonly servedThreads: readonly string[];
}

/**
 * Reads the steps that need an agent or a workspace and that no worker has
 * started, and where such a worker was last seen at work.
 *
 * Invariants:
 * - A step that ran, was deferred or was put back is not one of these: it
 *   has a bound of its own. Its attempts, its claim or its wait reason show it.
 * - A step merged with a newer request is due since that request, not since
 *   the first one.
 * - A notice names the step it announces by job id (`payload.waitingJobId`).
 *   A step is announced once. Only when that notice job failed for good, and
 *   not before `cutoff` has passed it, the step is found again, at most
 *   {@link MAX_ANNOUNCEMENTS} times in all.
 */
export async function readUnstartedSteps(
  db: Queryable,
  cutoff: Date,
  limit: number,
): Promise<UnstartedSteps> {
  const steps = await db.query<JobRow>(
    `SELECT ${JOB_COLUMNS} FROM job j
     WHERE state = 'queued' AND kind = ANY($1::text[])
       AND attempts = 0 AND claimed_at IS NULL AND wait_reason IS NULL
       AND GREATEST(created_at, available_at) <= $2::timestamptz
       AND (SELECT count(*) < $4
                   AND count(*) FILTER (WHERE told.state <> 'failed'
                                           OR told.finished_at > $2::timestamptz) = 0
            FROM job told
            WHERE told.thread_key = j.thread_key AND told.kind = 'run.notice'
              AND told.payload->>'waitingJobId' = j.id::text)
     ORDER BY id LIMIT $3`,
    [WATCHED_KINDS, cutoff, limit, MAX_ANNOUNCEMENTS],
  );
  if (steps.rows.length === 0) return { steps: [], servedThreads: [] };
  const served = await db.query<{ thread_key: string }>(
    `SELECT DISTINCT thread_key FROM job
     WHERE kind = ANY($1::text[]) AND (state = 'claimed' OR claimed_at > $2::timestamptz)`,
    [NEEDING_KINDS, cutoff],
  );
  return {
    steps: steps.rows.map(rowToJob).filter((job): job is Job => job !== null),
    servedThreads: served.rows.map((row) => row.thread_key),
  };
}

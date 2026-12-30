import type { Queryable } from "./db.js";
import { JOB_COLUMNS, rowToJob } from "./jobRow.js";
import type { JobRow } from "./jobRow.js";
import { ACCOUNT_BUSY, canRun, JOB_KINDS, JOB_NEEDS } from "./types.js";
import type { Job, JobKind } from "./types.js";
import type { WorkerPresence } from "./workerPresence.js";

/**
 * The steps that a worker with short capabilities never claims, derived from
 * the needs of each kind, without those that another wait bounds: the gate
 * bounds the wait for a scan. A look at an issue has no pull request to put a
 * notice on; `hail status` shows that it waits.
 */
const UNWATCHED: ReadonlySet<JobKind> = new Set(["run.scan", "run.build-look"]);
const WATCHED_KINDS = JOB_KINDS.filter(
  (kind) => JOB_NEEDS[kind].length > 0 && !UNWATCHED.has(kind),
);

/** How many notice jobs one step gets at most, when each of them fails for good. */
const MAX_ANNOUNCEMENTS = 3;
/** How long after a failed one the next is due. */
const ANNOUNCE_AGAIN_AFTER = "6 hours";

/** A step that nobody ever started, or that waits for a place in its agent's sign-in. */
export interface UnstartedStep {
  readonly job: Job;
  /** Since when it could have been started: its last request, or the time it was planned for. */
  readonly since: Date;
  /** True when workers do take it and find its agent's sign-in in use by other runs. */
  readonly accountBusy: boolean;
  /** True when no notice is due: one is on its way or arrived, or enough of them failed. */
  readonly told: boolean;
}

/**
 * Reads the steps that need an agent or a workspace, that no worker could
 * start and that are due since before `cutoff`: the ones not announced
 * first, then the oldest.
 *
 * Invariants:
 * - A step that ran, was deferred or was put back is not one of these: it
 *   has a bound of its own. Its attempts, its claim or its wait reason show it.
 *   The one exception is a step that waits for its agent's sign-in, which is
 *   due since it was queued: nothing tells people about that wait otherwise.
 * - A step behind another one of its own pull request is not one either: no
 *   worker may start it before that one ends.
 * - A step merged with a newer request is due since that request, not since
 *   the first one.
 * - A notice names the step it announces by job id (`payload.waitingJobId`).
 *   A step is announced once. Only when that notice job failed for good is it
 *   announced again, hours later and at most {@link MAX_ANNOUNCEMENTS} times.
 */
export async function readUnstartedSteps(
  db: Queryable,
  cutoff: Date,
  limit: number,
): Promise<readonly UnstartedStep[]> {
  const { rows } = await db.query<
    JobRow & Omit<UnstartedStep, "job" | "accountBusy"> & { readonly account_busy: boolean }
  >(
    `SELECT * FROM (
       SELECT ${JOB_COLUMNS}, COALESCE(wait_reason = $4, false) AS account_busy,
              CASE WHEN wait_reason = $4 THEN created_at
                   ELSE GREATEST(created_at, available_at) END AS since,
              (SELECT count(*) >= $5
                      OR bool_or(told.state <> 'failed'
                                 OR told.finished_at > now() - $6::interval) IS TRUE
               FROM job told
                      WHERE told.thread_key = j.thread_key AND told.kind = 'run.notice'
                        AND told.payload->>'waitingJobId' = j.id::text) AS told
       FROM job j
       WHERE state = 'queued' AND kind = ANY($1::text[])
         AND (wait_reason = $4
              OR (attempts = 0 AND claimed_at IS NULL AND wait_reason IS NULL
                  AND NOT EXISTS (SELECT 1 FROM job busy
                                  WHERE busy.thread_key = j.thread_key AND busy.state = 'claimed')))
     ) AS unstarted
     WHERE since <= $2::timestamptz
     ORDER BY told, since LIMIT $3`,
    [WATCHED_KINDS, cutoff, limit, ACCOUNT_BUSY, MAX_ANNOUNCEMENTS, ANNOUNCE_AGAIN_AFTER],
  );
  return rows.flatMap((row) => {
    const job = rowToJob(row);
    const { since, told, account_busy: accountBusy } = row;
    return job === null ? [] : [{ job, since, told, accountBusy }];
  });
}

/** Who could take a step now. */
export type WorkersFor =
  /** A `loop` that can take it is running, the longest one since `since`. */
  | { readonly is: "running"; readonly since: Date }
  /**
   * Such workers come as `once` or `drain` runs. `everyMs` is the time between
   * the starts of the last two, and null when only one is on record.
   */
  | { readonly is: "scheduled"; readonly lastSeen: Date; readonly everyMs: number | null }
  /** None is running. `lastSeen` is null when none is on record. */
  | { readonly is: "missing"; readonly lastSeen: Date | null };

/**
 * Tells a busy worker, a scheduled one and a missing one apart, by the signs
 * of life of the instance's processes. Pure.
 *
 * Invariants:
 * - Only a process whose capabilities cover the step counts: a worker that
 *   takes short jobs says nothing about an agent.
 * - Without a running `loop`, the last process decides what is normal. A
 *   `loop` that is gone is missing, whatever run somebody started last week.
 * - The run before the last one is looked for on the same host first. Two
 *   hosts that each run nightly, minutes apart, still run nightly.
 */
export function workersFor(kind: JobKind, processes: readonly WorkerPresence[]): WorkersFor {
  const able = processes
    .filter(({ capabilities }) => canRun(kind, capabilities))
    .sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime());
  const loops = able.filter(({ mode, alive }) => mode === "loop" && alive);
  const oldest = loops.at(-1);
  if (oldest !== undefined) return { is: "running", since: oldest.startedAt };
  const last = able.reduce<WorkerPresence | undefined>(
    (found, one) => (found === undefined || one.lastSeenAt > found.lastSeenAt ? one : found),
    undefined,
  );
  if (last === undefined) return { is: "missing", lastSeen: null };
  if (last.mode === "loop") return { is: "missing", lastSeen: last.lastSeenAt };
  const before = able.filter((one) => one.mode !== "loop" && one.startedAt < last.startedAt);
  const previous = before.find(({ host }) => host === last.host) ?? before[0];
  return {
    is: "scheduled",
    lastSeen: last.lastSeenAt,
    everyMs:
      previous === undefined ? null : last.startedAt.getTime() - previous.startedAt.getTime(),
  };
}

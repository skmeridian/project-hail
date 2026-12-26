import type { Queryable, SqlParam } from "./db.js";
import { isUniqueViolation } from "./dbErrors.js";
import { retiredOutcome, twinOutcome } from "./jobRow.js";
import { QUEUED_DEDUPE_INDEX } from "./queueSql.js";
import { RETIRED_JOB_KINDS } from "./types.js";
import type { ReapResult, RetiredJob } from "./types.js";

/**
 * Which claimed rows count as abandoned. `where(first)` is a SQL condition
 * over the `job` row whose parameters are numbered from `first`; `params`
 * are their values. The same condition selects the candidates and is
 * repeated in the write that takes each lease away.
 */
export interface Abandoned {
  where(first: number): string;
  readonly params: readonly SqlParam[];
  /** Human-readable note stored in `error` on the recovered row. */
  readonly why: string;
}

/**
 * Leases whose holder stopped heartbeating for `staleSeconds`, or, when
 * `idleSeconds` is given, whose work reported no activity for that long (the
 * claim time counts before the first report). The second test is what
 * catches a worker whose timer still heartbeats while its handler hangs.
 */
export function staleOrIdle(staleSeconds: number, idleSeconds?: number): Abandoned {
  const stale = (first: number): string =>
    `heartbeat_at < now() - make_interval(secs => $${String(first)})`;
  if (idleSeconds === undefined) {
    return {
      where: stale,
      params: [Math.max(0, staleSeconds)],
      why: "lease recovered: the holder stopped heartbeating",
    };
  }
  return {
    where: (first) =>
      `(${stale(first)} OR COALESCE(last_activity_at, claimed_at) < now() - make_interval(secs => $${String(first + 1)}))`,
    params: [Math.max(0, staleSeconds), Math.max(0, idleSeconds)],
    why: "lease recovered: the holder stopped heartbeating or its work made no progress",
  };
}

/**
 * Leases held by one of this host's workers (exact ids, never a prefix: a
 * prefix of `web-1` would also match `web-10`) that is not in the live list.
 */
export function deadHolder(
  hostWorkerIds: readonly string[],
  liveWorkerIds: readonly string[],
): Abandoned {
  return {
    where: (first) =>
      `claimed_by = ANY($${String(first)}::text[]) AND NOT (claimed_by = ANY($${String(first + 1)}::text[]))`,
    params: [[...hostWorkerIds], [...liveWorkerIds]],
    why: "lease recovered: the holding worker no longer exists",
  };
}

/** Leases of the given kinds whose work reported no activity for `idleSeconds` (the claim time counts before the first report). */
export function silentWork(idleSeconds: number, kinds: readonly string[]): Abandoned {
  return {
    where: (first) =>
      `kind = ANY($${String(first + 1)}::text[]) AND COALESCE(last_activity_at, claimed_at) < now() - make_interval(secs => $${String(first)})`,
    params: [Math.max(0, idleSeconds), [...kinds]],
    why: "lease recovered: the work made no progress",
  };
}

/**
 * Takes abandoned leases away.
 *
 * Candidates are read first, then each is recovered by its own statement
 * that REPEATS the abandonment condition and matches the lease token the row
 * was read with. A holder that heartbeats (or finishes, or is re-claimed)
 * between the read and the write therefore keeps its lease: the write
 * matches nothing. Without the repeated condition a live holder would lose
 * its lease while its agent kept running.
 *
 * A recovered job goes back to the queue with its spent attempt and its
 * claim-budget spend kept (so a job that kills its worker cannot loop for
 * ever); when a queued twin already holds its dedupe key it ends as
 * superseded instead. Clearing the lease token fences the old holder out.
 * The process that held the lease is never touched here.
 */
export async function recoverAbandoned(db: Queryable, rule: Abandoned): Promise<ReapResult> {
  const candidates = await db.query<{ id: string; lease_token: string | null }>(
    `SELECT id::text AS id, lease_token FROM job
     WHERE state = 'claimed' AND ${rule.where(1)}
     ORDER BY id`,
    rule.params,
  );
  const stillAbandoned = `id = $1::bigint AND state = 'claimed'
     AND lease_token IS NOT DISTINCT FROM $2 AND ${rule.where(4)}`;
  const requeued: string[] = [];
  const superseded: string[] = [];
  for (const row of candidates.rows) {
    try {
      const moved = await db.query(
        `UPDATE job
         SET state = 'queued', claimed_by = NULL, lease_token = NULL, claimed_at = NULL,
             heartbeat_at = NULL, last_activity_at = NULL, error = $3, updated_at = now()
         WHERE ${stillAbandoned}`,
        [row.id, row.lease_token, rule.why, ...rule.params],
      );
      if (moved.rowCount > 0) requeued.push(row.id);
    } catch (err) {
      if (!isUniqueViolation(err, QUEUED_DEDUPE_INDEX)) throw err;
      const ended = await db.query(
        `UPDATE job
         SET state = 'done', outcome = $3::jsonb, lease_token = NULL, finished_at = now(),
             updated_at = now()
         WHERE ${stillAbandoned}`,
        [row.id, row.lease_token, JSON.stringify(twinOutcome()), ...rule.params],
      );
      if (ended.rowCount > 0) superseded.push(row.id);
    }
  }
  return { requeued, superseded };
}

/**
 * Ends every waiting job of a retired kind as failed. A claimed one belongs to
 * an older worker that still runs; when that worker dies, its lease is taken
 * back first and the job ends here after it.
 */
export async function endRetired(db: Queryable): Promise<RetiredJob[]> {
  const ended = await db.query<{ id: string; kind: string }>(
    `UPDATE job
     SET state = 'failed', outcome = $2::jsonb, finished_at = now(), updated_at = now()
     WHERE state = 'queued' AND kind = ANY($1::text[])
     RETURNING id::text AS id, kind`,
    [[...RETIRED_JOB_KINDS], JSON.stringify(retiredOutcome())],
  );
  return ended.rows.map(({ id, kind }) => ({ jobId: id, kind }));
}

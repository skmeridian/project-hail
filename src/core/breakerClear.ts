/**
 * Ends a pause by hand, for the `hail breaker clear` command.
 *
 * Invariant: closing the pause, its audit row and the queue change are one
 * transaction, so a pause is never lifted with its pull requests left behind.
 */
import { createBreakerStore } from "./breakerStore.js";
import type { Db, Queryable, SqlParam } from "./db.js";
import type { BudgetScope } from "./types.js";

/** What {@link clearBreaker} did. */
export interface ClearedBreaker {
  /** Waiting jobs that are due now instead of at their next look. */
  readonly woken: number;
  /** Jobs that ended because the pause lasted too long, and were queued again. */
  readonly revived: number;
}

/**
 * The jobs a pause of scope `$1` with id `$2` could have held up. Of a paused
 * runner nobody recorded which jobs wanted it, so those are all waiting ones:
 * a job that is still paused by something else waits again.
 */
const IN_SCOPE = `($1::text IN ('runner', 'global')
  OR ($1 = 'thread' AND j.thread_key = $2::text)
  OR ($1 = 'repo' AND EXISTS (
    SELECT 1 FROM thread t WHERE t.thread_key = j.thread_key
      AND (t.repo = $2 OR $2 = 'id:' || t.repo_id || CASE t.forge WHEN '' THEN '' ELSE '@' || t.forge END))))`;

/** Makes the jobs that wait for a pause to end due now. */
const WAKE = `
  UPDATE job j SET available_at = now(), updated_at = now()
  WHERE j.state = 'queued' AND j.available_at > now()
    AND (j.error = 'runners-paused' OR j.error LIKE 'RunnersPausedError%')
    AND ${IN_SCOPE}`;

/**
 * Queues again what ended since `$3` only because the pause outlasted the
 * waiting a job may do. Not when the thread had a later job of the same kind:
 * that one carries the work. The step's counters go, or the new job would
 * start with the attempts the pause used up.
 */
const REVIVE = `
  WITH ended AS (
    SELECT DISTINCT ON (j.dedupe_key) j.kind, j.dedupe_key, j.thread_key, j.payload
    FROM job j
    WHERE j.state = 'failed' AND j.finished_at >= $3::timestamptz
      AND (j.outcome->>'reason' = 'runners-paused-too-long'
        OR (j.outcome->>'reason' = 'requeue-limit'
          AND j.outcome->>'summary' LIKE '%last reason: runners-paused%'))
      AND NOT EXISTS (SELECT 1 FROM job n
                      WHERE n.thread_key = j.thread_key AND n.kind = j.kind AND n.id > j.id)
      AND ${IN_SCOPE}
    ORDER BY j.dedupe_key, j.id DESC
  ), forgotten AS (
    DELETE FROM retry_budget b USING ended e, thread t
    WHERE t.thread_key = e.thread_key AND b.thread_key = e.thread_key
      AND b.head = t.head_sha AND b.step = e.kind AND b.counter IN ('attempt', 'not-now')
  )
  INSERT INTO job (kind, dedupe_key, thread_key, payload)
  SELECT kind, dedupe_key, thread_key, payload FROM ended
  ON CONFLICT (dedupe_key) WHERE state = 'queued' DO NOTHING`;

/**
 * Closes the breaker of a scope and lets the work it held up go on.
 *
 * It queues jobs without the ownership fence: they are jobs this database
 * already had, and each handler checks ownership and consent before it acts.
 *
 * @param actor Who did it, for the audit row.
 * @returns null when no breaker was open there; nothing is changed then.
 */
export function clearBreaker(
  db: Db,
  scope: BudgetScope,
  scopeId: string,
  actor: string,
  now: Date,
): Promise<ClearedBreaker | null> {
  return db.transaction(async (tx) => {
    const store = createBreakerStore(looselyTyped(tx), () => now);
    const breaker = await store.get(scope, scopeId);
    if (breaker === null || !(await store.close(scope, scopeId, actor))) return null;
    const woken = await tx.query(WAKE, [scope, scopeId]);
    const revived = await tx.query(REVIVE, [scope, scopeId, breaker.openedAt]);
    return { woken: woken.rowCount, revived: revived.rowCount };
  });
}

/** The breaker store declares its parameters as `unknown[]`; it passes only what the driver takes. */
export function looselyTyped(db: Queryable): Parameters<typeof createBreakerStore>[0] {
  return { query: (text, values) => db.query(text, values as readonly SqlParam[] | undefined) };
}

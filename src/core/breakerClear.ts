/**
 * Ends a pause by hand, for the `hail breaker clear` command.
 *
 * Invariant: closing the pause, its audit row and the queue change are one
 * transaction, so a pause is never lifted with its pull requests left behind.
 */
import { createBreakerStore } from "./breakerStore.js";
import type { Db, Queryable, SqlParam } from "./db.js";
import { JOB_FAILED_NOTICE } from "./jobEndings.js";
import { supersededOutcome } from "./jobRow.js";
import type { BudgetScope } from "./types.js";

/** What {@link clearBreaker} did. */
export interface ClearedBreaker {
  /** Waiting jobs that are due now instead of at their next look. */
  readonly woken: number;
  /** Jobs that ended because the pause lasted too long, and were queued again. */
  readonly revived: number;
}

/** The effect kinds that say a stop was announced; the pipeline names them. */
export interface StopEffects {
  /** The posted notice itself. */
  readonly notice: string;
  /** The mark that a person has the next move at a head. */
  readonly terminal: string;
}

/** The stop's effect kinds and the one that says people were mentioned for it. */
export interface PauseEffects extends StopEffects {
  readonly mention: string;
}

/** What a job waits for when a pause holds it up: the `wait_reason` that `RunnersPausedError` gives. */
const PAUSED = "'runners-paused'";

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
  WHERE j.state = 'queued' AND j.available_at > now() AND j.wait_reason = ${PAUSED}
    AND ${IN_SCOPE}`;

/**
 * What ended since `$3` only because the pause outlasted the waiting a job
 * may do. Not when the thread had a later job of the same kind: that one
 * carries the work.
 */
const ENDED = `
  SELECT DISTINCT ON (j.dedupe_key) j.id::text AS id, j.kind, j.thread_key,
         coalesce(j.payload->>'headSha', own.head_sha, '') AS head, j.outcome->>'reason' AS reason
  FROM job j LEFT JOIN thread own ON own.thread_key = j.thread_key
  WHERE j.state = 'failed' AND j.finished_at >= $3::timestamptz AND j.wait_reason = ${PAUSED}
    AND NOT EXISTS (SELECT 1 FROM job n
                    WHERE n.thread_key = j.thread_key AND n.kind = j.kind AND n.id > j.id)
    AND ${IN_SCOPE}
  ORDER BY j.dedupe_key, j.id DESC`;

interface EndedJob {
  readonly id: string;
  readonly kind: string;
  readonly thread_key: string;
  readonly head: string;
  readonly reason: string | null;
}

/**
 * Queues an ended job again and takes back that it had stopped.
 *
 * The step's counters go, or the new job would start with the attempts the
 * pause used up. The stop it announced goes too: while that mark stands, the
 * router and the fixer leave the next move to a person. If people were told
 * that the step had failed, one notice tells them that it goes on; if that
 * notice was still waiting to be posted, it is dropped and nobody is told
 * anything. A stop with another cause at the same head is left alone.
 */
async function revive(tx: Queryable, job: EndedJob, stops: PauseEffects): Promise<boolean> {
  const { thread_key: threadKey, head, kind } = job;
  await tx.query(
    `DELETE FROM retry_budget WHERE thread_key = $1 AND head = $2 AND step = $3
       AND counter IN ('attempt', 'not-now')`,
    [threadKey, head, kind],
  );
  const queued = await tx.query(
    `INSERT INTO job (kind, dedupe_key, thread_key, payload)
     SELECT kind, dedupe_key, thread_key, payload FROM job WHERE id = $1::bigint
     ON CONFLICT (dedupe_key) WHERE state = 'queued' DO NOTHING`,
    [job.id],
  );
  await tx.query(
    `UPDATE job SET state = 'done', outcome = $2::jsonb, finished_at = now(), updated_at = now()
     WHERE thread_key = $1 AND kind = 'run.notice' AND state = 'queued'
       AND payload->>'failedJobId' = $3`,
    [threadKey, JSON.stringify(supersededOutcome("resumed")), job.id],
  );
  const key = `${JOB_FAILED_NOTICE}:${kind}:${job.reason ?? "failed"}:${head}`;
  const told = await tx.query(
    `DELETE FROM effect WHERE thread_key = $1 AND kind = $2 AND head = $3 AND state = 'confirmed'
       AND starts_with(key, $4)`,
    [threadKey, stops.notice, head, key],
  );
  await tx.query(
    `DELETE FROM effect WHERE thread_key = $1 AND kind = $2 AND head = $3 AND state = 'confirmed'
       AND detail->>'kind' = $4 AND detail->>'reason' = $5`,
    [threadKey, stops.terminal, head, JOB_FAILED_NOTICE, job.reason ?? "failed"],
  );
  // A person took the pull request up again, so its next stop mentions people again.
  await tx.query(`DELETE FROM effect WHERE thread_key = $1 AND kind = $2`, [
    threadKey,
    stops.mention,
  ]);
  if (told.rowCount > 0) {
    const resumed = `resumed:pause-cleared:${head}`;
    // Told before at this head? Then the stop came back since, and "failed" would be the last word.
    await tx.query(
      `DELETE FROM effect WHERE thread_key = $1 AND kind = $2 AND head = $3 AND key = $4`,
      [threadKey, stops.notice, head, resumed],
    );
    await tx.query(
      `INSERT INTO job (kind, dedupe_key, thread_key, payload) VALUES ('run.notice', $1, $2, $3::jsonb)
       ON CONFLICT (dedupe_key) WHERE state = 'queued' DO NOTHING`,
      [
        `${threadKey}:run.notice:${resumed}`,
        threadKey,
        JSON.stringify({
          ...{ notice: "resumed", reason: "pause-cleared", headSha: head },
          detail: `The step ${kind} had stopped because of the pause. It is queued again; the earlier notice about it no longer applies.`,
        }),
      ],
    );
  }
  return queued.rowCount > 0;
}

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
  pause: { readonly scope: BudgetScope; readonly scopeId: string },
  actor: string,
  now: Date,
  stops: PauseEffects,
): Promise<ClearedBreaker | null> {
  const { scope, scopeId } = pause;
  return db.transaction(async (tx) => {
    const store = createBreakerStore(looselyTyped(tx), () => now);
    const breaker = await store.get(scope, scopeId);
    if (breaker === null || !(await store.close(scope, scopeId, actor))) return null;
    const woken = await tx.query(WAKE, [scope, scopeId]);
    const ended = await tx.query<EndedJob>(ENDED, [scope, scopeId, breaker.openedAt]);
    let revived = 0;
    for (const job of ended.rows) if (await revive(tx, job, stops)) revived += 1;
    return { woken: woken.rowCount, revived };
  });
}

/** The breaker store declares its parameters as `unknown[]`; it passes only what the driver takes. */
export function looselyTyped(db: Queryable): Parameters<typeof createBreakerStore>[0] {
  return { query: (text, values) => db.query(text, values as readonly SqlParam[] | undefined) };
}

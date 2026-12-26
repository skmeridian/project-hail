import type { Queryable, SqlParam } from "./db.js";
import { isUniqueViolation } from "./dbErrors.js";
import { JOB_COLUMNS, asJsonObject } from "./jobRow.js";
import { TransientError, mergePayloadKeepingMissing } from "./types.js";
import type { EnqueueResult, JobKind, NewJob, PayloadMergers, ThreadFact } from "./types.js";

/** Name of the index that allows one queued row per dedupe key. */
export const QUEUED_DEDUPE_INDEX = "job_queued_dedupe_key";

/** Name of the index that allows one claimed row per thread. */
export const CLAIMED_THREAD_INDEX = "job_claimed_thread_key";

/** Name of the index that makes an enqueue id unique. */
export const ENQUEUE_ID_INDEX = "job_enqueue_id";

/** The condition every write by a lease holder carries: `$1` job id, `$2` worker, `$3` lease token. */
export const FENCE = `id = $1::bigint AND state = 'claimed' AND claimed_by = $2 AND lease_token = $3`;

/** The retry budget counter the queue keeps for claims that ended without a word from the holder. */
export const CLAIM_COUNTER = "claim";

/** The head a job's retry budget is scoped to: the `headSha` its payload names, else none. */
const SCOPE_HEAD = `COALESCE(payload ->> 'headSha', '')`;

/**
 * Wraps a statement that takes a lease away from its holder by the holder's
 * own decision (finish, fail, re-queue, supersede) so that it also gives the
 * claim-time budget spend back, in the same statement. The result is one row
 * with `n`, the number of job rows the inner statement changed.
 *
 * Only a claim that ends with no write at all (the worker died or hung, and
 * the lease was reaped) keeps its spend.
 */
export function releasing(update: string): string {
  return `
    WITH released AS (${update} RETURNING thread_key, kind, payload),
    refund AS (
      UPDATE retry_budget b
      SET used = GREATEST(b.used - 1, 0), updated_at = now()
      FROM released r
      WHERE b.thread_key = r.thread_key AND b.head = COALESCE(r.payload ->> 'headSha', '')
        AND b.step = r.kind AND b.counter = '${CLAIM_COUNTER}'
      RETURNING 1
    )
    SELECT count(*)::int AS n FROM released`;
}

/** Runs a {@link releasing} statement and returns how many job rows it changed. */
export async function countReleased(
  db: Queryable,
  sql: string,
  params: readonly SqlParam[],
): Promise<number> {
  const result = await db.query<{ n: number }>(sql, params);
  return result.rows[0]?.n ?? 0;
}

const INSERT_JOB = `
  INSERT INTO job (kind, dedupe_key, thread_key, payload, available_at, delivery_id, enqueue_id)
  VALUES ($1, $2, $3, $4::jsonb, COALESCE($5::timestamptz, now()), $6, $7)
  ON CONFLICT (dedupe_key) WHERE state = 'queued' DO NOTHING
  RETURNING id::text AS id`;

const MOVED_ON = `
  SELECT 1 FROM job
  WHERE thread_key = $1 AND id <> $2::bigint
    AND (state IN ('queued', 'claimed') OR id <> ALL($3::bigint[]))
  LIMIT 1`;

const INSERT_FACT = `
  INSERT INTO effect (thread_key, kind, key, state, head, detail)
  VALUES ($1, $2, $3, 'confirmed', $4, $5::jsonb)
  ON CONFLICT (thread_key, kind, key) DO NOTHING`;

/**
 * Inserts a job of a thread on which nothing happened but the jobs `seen`;
 * see `JobStore.enqueueIfIdle`. Must run inside a transaction. The insert
 * comes first, because it waits for one with the same key that is under way
 * on another connection; the look at the thread then sees what that one did.
 */
export async function insertIfIdle(
  tx: Queryable,
  job: NewJob,
  seen: readonly string[],
  enqueueId: string,
  fact?: ThreadFact,
): Promise<EnqueueResult | null> {
  const created = await insertJob(tx, job, undefined, enqueueId);
  if (created === null) return null;
  const moved = await tx.query(MOVED_ON, [job.threadKey, created.jobId, [...seen]]);
  if (moved.rowCount === 0) {
    if (fact !== undefined) {
      const detail = JSON.stringify(fact.detail);
      await tx.query(INSERT_FACT, [job.threadKey, fact.kind, fact.key, fact.head ?? null, detail]);
    }
    return created;
  }
  await tx.query("DELETE FROM job WHERE id = $1::bigint", [created.jobId]);
  return null;
}

const LOCK_QUEUED = `
  SELECT id::text AS id, payload,
         (enqueue_id IS NOT DISTINCT FROM $2) AS created_by_this,
         ($2 = ANY(merge_ids)) AS merged_by_this
  FROM job
  WHERE dedupe_key = $1 AND state = 'queued'
  FOR UPDATE`;

interface QueuedTwin {
  readonly id: string;
  readonly payload: unknown;
  readonly created_by_this: boolean;
  readonly merged_by_this: boolean;
}

/** How many merged enqueue ids a row remembers. */
const MERGE_IDS_KEPT = 16;

/** Deferrals are counted per head: a job that now names another commit starts to count again. */
const MERGE_QUEUED = `
  UPDATE job
  SET payload = $2::jsonb,
      requeues = CASE WHEN payload ->> 'headSha' IS DISTINCT FROM $2::jsonb ->> 'headSha'
                      THEN 0 ELSE requeues END,
      available_at = GREATEST(available_at, COALESCE($3::timestamptz, now())),
      delivery_id = COALESCE($4, delivery_id),
      merge_ids = (merge_ids || $5::text)[
        GREATEST(1, cardinality(merge_ids) + 2 - ${String(MERGE_IDS_KEPT)}):],
      updated_at = now()
  WHERE id = $1::bigint`;

const FIND_ENQUEUED = `
  SELECT id::text AS id, (enqueue_id IS NOT DISTINCT FROM $2) AS created FROM job
  WHERE dedupe_key = $1 AND (enqueue_id = $2 OR $2 = ANY(merge_ids))
  ORDER BY id DESC
  LIMIT 1`;

/**
 * Looks for the effect of an earlier enqueue call by its id: the row it
 * created, or the queued row it merged into. An enqueue whose answer was
 * lost asks this before it is sent again.
 */
export async function findEnqueued(
  db: Queryable,
  dedupeKey: string,
  enqueueId: string,
): Promise<EnqueueResult | null> {
  const found = await db.query<{ id: string; created: boolean }>(FIND_ENQUEUED, [
    dedupeKey,
    enqueueId,
  ]);
  const row = found.rows[0];
  return row === undefined ? null : { jobId: row.id, created: row.created };
}

/**
 * Inserts a job unless a queued row already holds its dedupe key.
 * @returns the new row, or null when there is a queued twin to merge into.
 */
export async function insertJob(
  db: Queryable,
  job: NewJob,
  availableAt: Date | undefined,
  enqueueId: string,
): Promise<EnqueueResult | null> {
  if (job.threadKey === "") throw new Error("a job needs a non-empty threadKey");
  const inserted = await db.query<{ id: string }>(INSERT_JOB, [
    job.kind,
    job.dedupeKey,
    job.threadKey,
    JSON.stringify(job.payload),
    availableAt ?? job.availableAt ?? null,
    job.deliveryId ?? null,
    enqueueId,
  ]);
  const created = inserted.rows[0];
  return created === undefined ? null : { jobId: created.id, created: true };
}

/**
 * Inserts a job, or merges it into the queued row that already holds its
 * dedupe key. Must run inside a transaction: the queued row is locked while
 * the payloads are merged, so two enqueues cannot lose each other's fields.
 *
 * On a merge the payload is combined by the kind's merge function (by
 * default every field the newer payload lacks is kept), and the row keeps
 * the LATER of its own and the new earliest run time, so a merge never cuts
 * a backoff or a "not before" short.
 */
export async function upsertJob(
  tx: Queryable,
  job: NewJob,
  availableAt: Date | undefined,
  merges: PayloadMergers,
  enqueueId: string,
): Promise<EnqueueResult> {
  // The queued row can be claimed between the insert that found it and the
  // lock; then there is no queued twin any more and the insert is tried again.
  for (let round = 0; round < 4; round += 1) {
    const created = await insertJob(tx, job, availableAt, enqueueId);
    if (created !== null) return created;

    const locked = await tx.query<QueuedTwin>(LOCK_QUEUED, [job.dedupeKey, enqueueId]);
    const queued = locked.rows[0];
    if (queued === undefined) continue;
    // This very enqueue already reached the row (its answer was lost): do not apply it twice.
    if (queued.created_by_this) return { jobId: queued.id, created: true };
    if (queued.merged_by_this) return { jobId: queued.id, created: false };
    const merge = merges[job.kind] ?? mergePayloadKeepingMissing;
    const payload = merge(asJsonObject(queued.payload), job.payload);
    await tx.query(MERGE_QUEUED, [
      queued.id,
      JSON.stringify(payload),
      availableAt ?? job.availableAt ?? null,
      job.deliveryId ?? null,
      enqueueId,
    ]);
    return { jobId: queued.id, created: false };
  }
  throw new TransientError("could not enqueue: the queued row for this key kept changing");
}

/**
 * Upserts several jobs in one transaction, in a fixed key order so two
 * transactions touching the same keys cannot deadlock. Results come back in
 * the order the jobs were given. The surrounding transaction is what makes a
 * replay safe here, so each job simply gets a fresh enqueue id.
 */
export async function upsertJobs(
  tx: Queryable,
  jobs: readonly NewJob[],
  merges: PayloadMergers,
  newId: () => string,
): Promise<EnqueueResult[]> {
  const order = jobs
    .map((job, index) => ({ job, index }))
    .sort((a, b) =>
      a.job.dedupeKey < b.job.dedupeKey
        ? -1
        : a.job.dedupeKey > b.job.dedupeKey
          ? 1
          : a.index - b.index,
    );
  const results = new Array<EnqueueResult | undefined>(jobs.length);
  for (const { job, index } of order) {
    results[index] = await upsertJob(tx, job, undefined, merges, newId());
  }
  return results.filter((result): result is EnqueueResult => result !== undefined);
}

/** True for the unique violation raised when an enqueue id is inserted a second time. */
export function isEnqueueReplay(err: unknown): boolean {
  return isUniqueViolation(err, ENQUEUE_ID_INDEX);
}

/**
 * One claim attempt. Parameters: worker, include kinds, exclude kinds,
 * priority threads, lease token.
 *
 * The same statement spends one unit of the job's `(thread, head, step)`
 * claim budget and returns the new total as `claims`, so the spend cannot be
 * lost between the claim and a later write: a worker that dies right after
 * claiming has still spent it.
 */
export const CLAIM_SQL = `
  WITH candidate AS (
    SELECT q.id AS candidate_id
    FROM job q
    WHERE q.state = 'queued'
      AND q.available_at <= now()
      AND q.kind = ANY($2::text[])
      AND NOT (q.kind = ANY($3::text[]))
      AND NOT EXISTS (
        SELECT 1 FROM job c WHERE c.state = 'claimed' AND c.thread_key = q.thread_key
      )
    ORDER BY (q.thread_key = ANY($4::text[])) DESC, q.id ASC
    LIMIT 1
    FOR UPDATE OF q SKIP LOCKED
  ),
  claimed AS (
    UPDATE job
    SET state = 'claimed', claimed_by = $1, lease_token = $5, claimed_at = now(),
        heartbeat_at = now(), last_activity_at = NULL, attempts = attempts + 1,
        wait_reason = NULL, updated_at = now()
    FROM candidate
    WHERE job.id = candidate.candidate_id
    RETURNING ${JOB_COLUMNS}
  ),
  spent AS (
    INSERT INTO retry_budget (thread_key, head, step, counter, used)
    SELECT thread_key, ${SCOPE_HEAD}, kind, '${CLAIM_COUNTER}', 1 FROM claimed
    ON CONFLICT (thread_key, head, step, counter)
    DO UPDATE SET used = retry_budget.used + 1, updated_at = now()
    RETURNING used
  )
  SELECT claimed.*, (SELECT used FROM spent) AS claims FROM claimed`;

/** Reads the row a claim call produced, by its token, with the current claim budget total. */
export const CLAIM_BY_TOKEN_SQL = `
  SELECT ${JOB_COLUMNS},
         (SELECT b.used FROM retry_budget b
          WHERE b.thread_key = job.thread_key AND b.head = ${SCOPE_HEAD}
            AND b.step = job.kind AND b.counter = '${CLAIM_COUNTER}') AS claims
  FROM job
  WHERE lease_token = $1 AND state = 'claimed' AND claimed_by = $2`;

/** Kinds as plain strings for an array parameter. */
export function kindArray(kinds: readonly JobKind[] | undefined): string[] {
  return kinds === undefined ? [] : [...kinds];
}

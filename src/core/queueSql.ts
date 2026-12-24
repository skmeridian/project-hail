import type { Queryable } from "./db.js";
import { isUniqueViolation } from "./dbErrors.js";
import { JOB_COLUMNS, asJsonObject, twinOutcome } from "./jobRow.js";
import { mergePayloadShallow } from "./storeTypes.js";
import type { PayloadMergeByKind } from "./storeTypes.js";
import { TransientError } from "./types.js";
import type { EnqueueResult, JobKind, NewJob, ReapResult } from "./types.js";

/** Name of the index that allows one queued row per dedupe key. */
export const QUEUED_DEDUPE_INDEX = "job_queued_dedupe_key";

/** Name of the index that allows one claimed row per thread. */
export const CLAIMED_THREAD_INDEX = "job_claimed_thread_key";

/** The condition every write by a lease holder carries: `$1` job id, `$2` worker, `$3` claim counter. */
export const FENCE = `id = $1::bigint AND state = 'claimed' AND claimed_by = $2 AND lease_seq = $3`;

const INSERT_JOB = `
  INSERT INTO job (kind, dedupe_key, thread_key, payload, available_at, delivery_id)
  VALUES ($1, $2, $3, $4::jsonb, COALESCE($5::timestamptz, now()), $6)
  ON CONFLICT (dedupe_key) WHERE state = 'queued' DO NOTHING
  RETURNING id::text AS id`;

const LOCK_QUEUED = `
  SELECT id::text AS id, payload FROM job
  WHERE dedupe_key = $1 AND state = 'queued'
  FOR UPDATE`;

const MERGE_QUEUED = `
  UPDATE job
  SET payload = $2::jsonb,
      available_at = COALESCE($3::timestamptz, now()),
      delivery_id = COALESCE($4, delivery_id),
      updated_at = now()
  WHERE id = $1::bigint`;

/**
 * Inserts a job unless a queued row already holds its dedupe key.
 * @returns the new row, or null when there is a queued twin to merge into.
 */
export async function insertJob(
  db: Queryable,
  job: NewJob,
  availableAt: Date | undefined,
): Promise<EnqueueResult | null> {
  if (job.threadKey === "") throw new Error("a job needs a non-empty threadKey");
  const inserted = await db.query<{ id: string }>(INSERT_JOB, [
    job.kind,
    job.dedupeKey,
    job.threadKey,
    JSON.stringify(job.payload),
    availableAt ?? job.availableAt ?? null,
    job.deliveryId ?? null,
  ]);
  const created = inserted.rows[0];
  return created === undefined ? null : { jobId: created.id, created: true };
}

/**
 * Inserts a job, or merges it into the queued row that already holds its
 * dedupe key. Must run inside a transaction: the queued row is locked while
 * the payloads are merged, so two enqueues cannot lose each other's fields.
 *
 * On a merge the newer call decides when the job may run and which delivery
 * it is attributed to; the payload is combined by the kind's merge function,
 * which by default keeps every field the newer payload does not carry.
 */
export async function upsertJob(
  tx: Queryable,
  job: NewJob,
  availableAt: Date | undefined,
  merges: PayloadMergeByKind,
): Promise<EnqueueResult> {
  const at = availableAt ?? job.availableAt ?? null;
  // The queued row can be claimed between the insert that found it and the
  // lock; then there is no queued twin any more and the insert is tried again.
  for (let round = 0; round < 4; round += 1) {
    const created = await insertJob(tx, job, availableAt);
    if (created !== null) return created;

    const locked = await tx.query<{ id: string; payload: unknown }>(LOCK_QUEUED, [job.dedupeKey]);
    const queued = locked.rows[0];
    if (queued === undefined) continue;
    const merge = merges[job.kind] ?? mergePayloadShallow;
    const payload = merge(asJsonObject(queued.payload), job.payload);
    await tx.query(MERGE_QUEUED, [queued.id, JSON.stringify(payload), at, job.deliveryId ?? null]);
    return { jobId: queued.id, created: false };
  }
  throw new TransientError("could not enqueue: the queued row for this key kept changing");
}

/**
 * Upserts several jobs in one transaction, in a fixed key order so two
 * transactions touching the same keys cannot deadlock. Results come back in
 * the order the jobs were given.
 */
export async function upsertJobs(
  tx: Queryable,
  jobs: readonly NewJob[],
  merges: PayloadMergeByKind,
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
    results[index] = await upsertJob(tx, job, undefined, merges);
  }
  return results.filter((result): result is EnqueueResult => result !== undefined);
}

/** A claimed row picked for recovery, with the claim counter it was read at. */
export interface StaleLease {
  readonly id: string;
  readonly lease_seq: number;
}

const RECOVER_TO_QUEUE = `
  UPDATE job
  SET state = 'queued', claimed_by = NULL, claim_token = NULL, claimed_at = NULL,
      heartbeat_at = NULL, last_activity_at = NULL, lease_seq = lease_seq + 1,
      error = $3, updated_at = now()
  WHERE id = $1::bigint AND state = 'claimed' AND lease_seq = $2`;

const RECOVER_AS_SUPERSEDED = `
  UPDATE job
  SET state = 'failed', outcome = $3::jsonb, error = $4, finished_at = now(),
      lease_seq = lease_seq + 1, updated_at = now()
  WHERE id = $1::bigint AND state = 'claimed' AND lease_seq = $2`;

/**
 * Takes abandoned leases away, one row per statement, check-then-act on the
 * claim counter each row was read at: a row that moved on in the meantime is
 * left alone. A recovered job goes back to the queue with its spent attempt
 * kept (so a job that kills its worker cannot loop for ever); when a queued
 * twin already holds its dedupe key it ends as superseded instead.
 *
 * Bumping the claim counter is what fences the old holder out. The process
 * that held the lease is never touched here.
 */
export async function recoverLeases(
  db: Queryable,
  leases: readonly StaleLease[],
  why: string,
): Promise<ReapResult> {
  const requeued: string[] = [];
  const superseded: string[] = [];
  for (const lease of leases) {
    try {
      const moved = await db.query(RECOVER_TO_QUEUE, [lease.id, lease.lease_seq, why]);
      if (moved.rowCount > 0) requeued.push(lease.id);
    } catch (err) {
      if (!isUniqueViolation(err, QUEUED_DEDUPE_INDEX)) throw err;
      const outcome = twinOutcome();
      const ended = await db.query(RECOVER_AS_SUPERSEDED, [
        lease.id,
        lease.lease_seq,
        JSON.stringify(outcome),
        outcome.summary,
      ]);
      if (ended.rowCount > 0) superseded.push(lease.id);
    }
  }
  return { requeued, superseded };
}

/** One claim attempt. Parameters: worker, include kinds, exclude kinds, priority threads, claim token. */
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
  )
  UPDATE job
  SET state = 'claimed', claimed_by = $1, claim_token = $5::uuid, claimed_at = now(),
      heartbeat_at = now(), last_activity_at = NULL, attempts = attempts + 1,
      lease_seq = lease_seq + 1, updated_at = now()
  FROM candidate
  WHERE job.id = candidate.candidate_id
  RETURNING ${JOB_COLUMNS}`;

/** Reads the row a claim call produced, by its token. */
export const CLAIM_BY_TOKEN_SQL = `
  SELECT ${JOB_COLUMNS} FROM job
  WHERE claim_token = $1::uuid AND state = 'claimed' AND claimed_by = $2`;

/** Kinds as plain strings for an array parameter. */
export function kindArray(kinds: readonly JobKind[] | undefined): string[] {
  return kinds === undefined ? [] : [...kinds];
}

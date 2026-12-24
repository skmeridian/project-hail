import { randomUUID } from "node:crypto";

import type { Db } from "./db.js";
import { isUniqueViolation } from "./dbErrors.js";
import { JOB_COLUMNS, clipError, fenceParams, isJobId, requeueLimitOutcome } from "./jobRow.js";
import { rowToClaimed, rowToJob, supersededOutcome, terminalState, twinOutcome } from "./jobRow.js";
import type { JobRow } from "./jobRow.js";
import { CLAIM_BY_TOKEN_SQL, CLAIM_SQL, CLAIMED_THREAD_INDEX, FENCE } from "./queueSql.js";
import { QUEUED_DEDUPE_INDEX, insertJob, kindArray, recoverLeases } from "./queueSql.js";
import { upsertJob, upsertJobs } from "./queueSql.js";
import type { StaleLease } from "./queueSql.js";
import { DEFAULT_MAX_REQUEUES } from "./storeTypes.js";
import type { JobStoreExt, JobStoreOptions, RequeueResult } from "./storeTypes.js";
import { JOB_KINDS } from "./types.js";
import type {
  ClaimOptions,
  ClaimedJob,
  EnqueueResult,
  FailOptions,
  IngestResult,
} from "./types.js";
import type { Job, JobFilter, JobKind, JobState, Lease, NewDelivery, NewJob } from "./types.js";
import type { Outcome, PayloadMergers, QueueStats, ReapResult, RequeueOptions } from "./types.js";
import type { SupersedeGuard } from "./types.js";

/** How often one claim call tries again after another claimer won the same thread. */
const MAX_CLAIM_RACES = 12;

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 1_000;

/** Options for {@link PgJobStore}. */
export interface PgJobStoreOptions extends JobStoreOptions {
  /** Source of lease tokens; must be unique and unguessable. Injected so tests can be deterministic. */
  readonly newToken?: () => string;
}

/**
 * The job queue on Postgres. Safe with any number of workers on any number
 * of hosts: every rule is enforced by the database (unique indexes and fenced
 * updates), never by what a caller remembers. All times are the database's
 * clock, so hosts with skewed clocks agree on what is due and what is stale.
 */
export class PgJobStore implements JobStoreExt {
  private readonly merges: PayloadMergers;
  private readonly maxRequeues: number;
  private readonly newToken: () => string;

  constructor(
    private readonly db: Db,
    options: PgJobStoreOptions = {},
  ) {
    this.merges = options.payloadMerge ?? {};
    this.maxRequeues = Math.max(0, Math.floor(options.maxRequeues ?? DEFAULT_MAX_REQUEUES));
    this.newToken = options.newToken ?? randomUUID;
  }

  /**
   * Replaying is safe: the delivery identity (forge instance and delivery id)
   * makes the second run a recorded duplicate.
   */
  ingest(delivery: NewDelivery, jobs: readonly NewJob[]): Promise<IngestResult> {
    return this.db.retry("replay-safe", () =>
      this.db.transaction(async (tx) => {
        const recorded = await tx.query(
          `INSERT INTO delivery (forge_id, delivery_guid, event, action, repo, payload)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           ON CONFLICT (forge_id, delivery_guid) DO NOTHING
           RETURNING id`,
          [
            delivery.forgeId ?? "",
            delivery.deliveryId,
            delivery.event,
            delivery.action,
            delivery.repo,
            JSON.stringify(delivery.payload),
          ],
        );
        if (recorded.rowCount === 0) {
          return { duplicate: true, deliveryId: delivery.deliveryId, jobs: [] };
        }
        const stamped = jobs.map((job) =>
          job.deliveryId === undefined ? { ...job, deliveryId: delivery.deliveryId } : job,
        );
        const enqueued = await upsertJobs(tx, stamped, this.merges);
        return { duplicate: false, deliveryId: delivery.deliveryId, jobs: enqueued };
      }),
    );
  }

  enqueue(job: NewJob): Promise<EnqueueResult> {
    return this.upsert(job, undefined);
  }

  enqueueAt(job: NewJob, availableAt: Date): Promise<EnqueueResult> {
    return this.upsert(job, availableAt);
  }

  /**
   * Replaying is safe: a second run merges into the row the first one queued.
   * The common case (no queued twin) is one plain insert; only a merge needs
   * a transaction, to hold the queued row while the payloads are combined.
   */
  private upsert(job: NewJob, availableAt: Date | undefined): Promise<EnqueueResult> {
    return this.db.retry("replay-safe", async (attempt) => {
      if (attempt === 1) {
        const created = await insertJob(this.db, job, availableAt);
        if (created !== null) return created;
      }
      return this.db.transaction((tx) => upsertJob(tx, job, availableAt, this.merges));
    });
  }

  /**
   * One statement picks and claims. A claimer that loses a thread to a
   * concurrent claimer is told so by the unique index and looks again; the
   * winner's row is then visible, so the next look skips that thread.
   *
   * Each call generates a fresh lease token. It is the fence for every later
   * write, and it makes the claim itself replayable: if the connection drops
   * before the answer arrives, the retry first looks for a row claimed with
   * that token instead of claiming a second job.
   */
  async claim(options: ClaimOptions): Promise<ClaimedJob | null> {
    const include = kindArray(options.includeKinds ?? JOB_KINDS);
    if (include.length === 0) return null;
    const params = [
      options.workerId,
      include,
      kindArray(options.excludeKinds),
      [...(options.priorityThreads ?? [])],
      this.newToken(),
    ] as const;

    const row = await this.db.retry("replay-safe", async (attempt) => {
      if (attempt > 1) {
        const prior = await this.db.query<JobRow>(CLAIM_BY_TOKEN_SQL, [params[4], params[0]]);
        if (prior.rows[0] !== undefined) return prior.rows[0];
      }
      for (let race = 0; race < MAX_CLAIM_RACES; race += 1) {
        try {
          const claimed = await this.db.query<JobRow>(CLAIM_SQL, params);
          return claimed.rows[0] ?? null;
        } catch (err) {
          if (!isUniqueViolation(err, CLAIMED_THREAD_INDEX)) throw err;
        }
      }
      return null;
    });
    return row === null ? null : rowToClaimed(row);
  }

  /**
   * The reported activity time is clamped to the span from the claim to the
   * database's own now, and never moves backwards: a worker with a skewed
   * clock cannot make a silent job look alive.
   */
  heartbeat(lease: Lease, activityAt?: Date): Promise<boolean> {
    const fence = fenceParams(lease);
    if (fence === null) return Promise.resolve(false);
    return this.db.retry("replay-safe", async () => {
      const result = await this.db.query(
        `UPDATE job
         SET heartbeat_at = now(),
             last_activity_at = CASE
               WHEN $4::timestamptz IS NULL THEN last_activity_at
               ELSE GREATEST(
                 COALESCE(last_activity_at, claimed_at),
                 LEAST(GREATEST($4::timestamptz, claimed_at), now())
               ) END,
             updated_at = now()
         WHERE ${FENCE}`,
        [...fence, activityAt ?? null],
      );
      return result.rowCount > 0;
    });
  }

  finish(lease: Lease, outcome: Outcome, followUps: readonly NewJob[] = []): Promise<boolean> {
    const fence = fenceParams(lease);
    if (fence === null) return Promise.resolve(false);
    const state = terminalState(outcome);
    const params = [
      ...fence,
      state,
      JSON.stringify(outcome),
      state === "failed" ? clipError(outcome.summary) : null,
    ] as const;
    if (followUps.length === 0) {
      return this.settle(lease, async () => (await this.db.query(END_SQL, params)).rowCount > 0);
    }
    return this.settle(lease, () =>
      this.db.transaction(async (tx) => {
        const ended = await tx.query(END_SQL, params);
        if (ended.rowCount === 0) return false;
        await upsertJobs(tx, followUps, this.merges);
        return true;
      }),
    );
  }

  /** {@link finish} with follow-ups, under the name the worker's outbox contract uses. */
  finishWithFollowUps(
    lease: Lease,
    outcome: Outcome,
    followUps: readonly NewJob[],
  ): Promise<boolean> {
    return this.finish(lease, outcome, followUps);
  }

  fail(lease: Lease, options: FailOptions): Promise<boolean> {
    const error = clipError(options.error);
    if (!options.retry) {
      const outcome = options.outcome ?? { kind: "failed", summary: error };
      return this.settle(lease, () =>
        this.end(lease, terminalState(outcome), outcome, clipError(options.error)),
      );
    }
    const delay = Math.max(0, options.delaySeconds ?? 0);
    return this.settle(lease, () =>
      this.backToQueue(lease, () =>
        this.db.query(
          `UPDATE job
           SET state = 'queued', error = $4, available_at = now() + make_interval(secs => $5),
               updated_at = now()
           WHERE ${FENCE}`,
          [...(fenceParams(lease) ?? NO_ROW), error, delay],
        ),
      ),
    );
  }

  async requeueWithoutAttempt(lease: Lease, options: RequeueOptions): Promise<boolean> {
    return (await this.requeueBounded(lease, options)) !== "lease-lost";
  }

  async requeueBounded(lease: Lease, options: RequeueOptions): Promise<RequeueResult> {
    const seen: { result: RequeueResult | null } = { result: null };
    const reason = clipError(options.reason);
    const applied = await this.settle(lease, async () => {
      const requeued = await this.backToQueue(lease, () =>
        this.db.query(
          `UPDATE job
           SET state = 'queued', attempts = GREATEST(attempts - 1, 0), requeues = requeues + 1,
               error = $4, available_at = $5::timestamptz, updated_at = now()
           WHERE ${FENCE} AND requeues < $6`,
          [...(fenceParams(lease) ?? NO_ROW), reason, options.availableAt, this.maxRequeues],
        ),
      );
      if (requeued !== false) {
        seen.result = requeued === true ? "requeued" : "superseded";
        return true;
      }
      // Either the lease is gone or the bound is reached; only the second
      // still matches the fence, and then the job stops here.
      const outcome = requeueLimitOutcome(options.reason, this.maxRequeues);
      const stopped = await this.end(lease, "failed", outcome, outcome.summary);
      if (stopped) seen.result = "exhausted";
      return stopped;
    });
    if (!applied) return "lease-lost";
    // A replay that found the write already applied cannot tell which branch
    // ran; "requeued" is the answer that makes the caller do nothing further.
    return seen.result ?? "requeued";
  }

  /**
   * Replaying is safe: a job that is no longer claimed is simply reported as
   * such. With `expected`, the row must still be the claim the caller saw.
   */
  supersede(jobId: string, reason: string, expected: SupersedeGuard = {}): Promise<boolean> {
    if (!isJobId(jobId)) return Promise.resolve(false);
    const outcome = supersededOutcome(reason);
    return this.db.retry("replay-safe", async () => {
      const result = await this.db.query(
        `UPDATE job
         SET state = 'done', outcome = $2::jsonb, lease_token = NULL, finished_at = now(),
             updated_at = now()
         WHERE id = $1::bigint AND state = 'claimed'
           AND ($3::int IS NULL OR attempts = $3::int)
           AND ($4::text IS NULL OR lease_token = $4::text)
           AND ($5::text IS NULL OR claimed_by = $5::text)`,
        [
          jobId,
          JSON.stringify(outcome),
          expected.attempt ?? null,
          expected.token ?? null,
          expected.workerId ?? null,
        ],
      );
      return result.rowCount > 0;
    });
  }

  supersedeQueued(threadKey: string, reason: string, kinds?: readonly JobKind[]): Promise<number> {
    const outcome = supersededOutcome(reason);
    return this.db.retry("replay-safe", async () => {
      const result = await this.db.query(
        `UPDATE job
         SET state = 'done', outcome = $2::jsonb, finished_at = now(), updated_at = now()
         WHERE thread_key = $1 AND state = 'queued'
           AND ($3::text[] IS NULL OR kind = ANY($3::text[]))`,
        [threadKey, JSON.stringify(outcome), kinds === undefined ? null : [...kinds]],
      );
      return result.rowCount;
    });
  }

  reap(staleSeconds: number): Promise<ReapResult> {
    return this.recover(
      `SELECT id::text AS id, lease_token FROM job
       WHERE state = 'claimed' AND heartbeat_at < now() - make_interval(secs => $1)
       ORDER BY id`,
      [Math.max(0, staleSeconds)],
      "lease recovered: the holder stopped heartbeating",
    );
  }

  reapDeadHolders(workerIdPrefix: string, liveWorkerIds: readonly string[]): Promise<ReapResult> {
    return this.recover(
      `SELECT id::text AS id, lease_token FROM job
       WHERE state = 'claimed' AND starts_with(claimed_by, $1) AND NOT (claimed_by = ANY($2::text[]))
       ORDER BY id`,
      [workerIdPrefix, [...liveWorkerIds]],
      "lease recovered: the holding worker no longer exists",
    );
  }

  reapSilent(idleSeconds: number, kinds: readonly JobKind[]): Promise<ReapResult> {
    return this.recover(
      `SELECT id::text AS id, lease_token FROM job
       WHERE state = 'claimed' AND kind = ANY($2::text[])
         AND COALESCE(last_activity_at, claimed_at) < now() - make_interval(secs => $1)
       ORDER BY id`,
      [Math.max(0, idleSeconds), [...kinds]],
      "lease recovered: the work made no progress",
    );
  }

  async stats(): Promise<QueueStats> {
    const [states, kinds, oldest] = await this.db.retry("replay-safe", () =>
      Promise.all([
        this.db.query<{ state: JobState; n: number }>(
          `SELECT state, count(*)::int AS n FROM job GROUP BY state`,
        ),
        this.db.query<{ kind: string; n: number }>(
          `SELECT kind, count(*)::int AS n FROM job WHERE state = 'queued' GROUP BY kind`,
        ),
        this.db.query<{ oldest: Date | null }>(
          `SELECT min(created_at) AS oldest FROM job WHERE state = 'queued'`,
        ),
      ]),
    );
    const byState: Record<JobState, number> = { queued: 0, claimed: 0, done: 0, failed: 0 };
    for (const row of states.rows) byState[row.state] = row.n;
    const queuedByKind: Partial<Record<JobKind, number>> = {};
    for (const kind of JOB_KINDS) {
      const found = kinds.rows.find((row) => row.kind === kind);
      if (found !== undefined) queuedByKind[kind] = found.n;
    }
    return { byState, queuedByKind, oldestQueuedAt: oldest.rows[0]?.oldest ?? null };
  }

  async list(filter: JobFilter = {}): Promise<Job[]> {
    const limit = Math.min(
      MAX_LIST_LIMIT,
      Math.max(1, Math.floor(filter.limit ?? DEFAULT_LIST_LIMIT)),
    );
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<JobRow>(
        `SELECT ${JOB_COLUMNS} FROM job
         WHERE kind = ANY($1::text[])
           AND ($2::text[] IS NULL OR state = ANY($2::text[]))
           AND ($3::text IS NULL OR thread_key = $3)
         ORDER BY id DESC
         LIMIT $4`,
        [
          [...(filter.kinds ?? JOB_KINDS)],
          filter.states === undefined ? null : [...filter.states],
          filter.threadKey ?? null,
          limit,
        ],
      ),
    );
    return result.rows.map(rowToJob).filter((job): job is Job => job !== null);
  }

  async get(jobId: string): Promise<Job | null> {
    if (!isJobId(jobId)) return null;
    const result = await this.db.retry("replay-safe", () =>
      this.db.query<JobRow>(`SELECT ${JOB_COLUMNS} FROM job WHERE id = $1::bigint`, [jobId]),
    );
    const row = result.rows[0];
    return row === undefined ? null : rowToJob(row);
  }

  /** Ends the claimed row in a terminal state, fenced by the lease. */
  private async end(
    lease: Lease,
    state: "done" | "failed",
    outcome: Outcome,
    error: string,
  ): Promise<boolean> {
    const fence = fenceParams(lease);
    if (fence === null) return false;
    const result = await this.db.query(END_SQL, [
      ...fence,
      state,
      JSON.stringify(outcome),
      state === "failed" ? error : null,
    ]);
    return result.rowCount > 0;
  }

  /**
   * Runs a fenced "back to queued" update. When a queued twin already holds
   * the dedupe key the row cannot be queued too; the twin carries the work,
   * so this row ends as superseded. @returns true (queued), "twin" (ended as
   * superseded) or false (the fence did not match).
   */
  private async backToQueue(
    lease: Lease,
    update: () => Promise<{ readonly rowCount: number }>,
  ): Promise<boolean | "twin"> {
    try {
      return (await update()).rowCount > 0;
    } catch (err) {
      if (!isUniqueViolation(err, QUEUED_DEDUPE_INDEX)) throw err;
      const outcome = twinOutcome();
      return (await this.end(lease, "done", outcome, outcome.summary)) ? "twin" : false;
    }
  }

  /**
   * Runs a write that gives the lease up, and answers whether it applied.
   *
   * The write is fenced, so sending it again after a lost connection cannot
   * apply it twice; but the second run then matches nothing and would look
   * like a lost lease. So a replay that changes nothing checks whether the
   * row was released by exactly this lease: no longer claimed, and still
   * carrying this lease's token. A lease that is taken away has its token
   * cleared, and a new claim writes a new one.
   */
  private settle(lease: Lease, write: () => Promise<boolean | "twin">): Promise<boolean> {
    const fence = fenceParams(lease);
    if (fence === null) return Promise.resolve(false);
    return this.db.retry("replay-safe", async (attempt) => {
      if ((await write()) !== false) return true;
      if (attempt === 1) return false;
      const released = await this.db.query(
        `SELECT 1 FROM job
         WHERE id = $1::bigint AND state <> 'claimed' AND claimed_by = $2 AND lease_token = $3`,
        fence,
      );
      return released.rowCount > 0;
    });
  }

  /** Reaping is check-then-act per row, so replaying it is safe. */
  private recover(
    select: string,
    params: readonly (string | number | readonly string[])[],
    why: string,
  ): Promise<ReapResult> {
    return this.db.retry("replay-safe", async () => {
      const stale = await this.db.query<StaleLease>(select, params);
      return recoverLeases(this.db, stale.rows, why);
    });
  }
}

/** Fence parameters that match no row, for a lease this store cannot honour. */
const NO_ROW = ["0", "", ""] as const;

const END_SQL = `
  UPDATE job
  SET state = $4, outcome = $5::jsonb, error = $6, finished_at = now(), updated_at = now()
  WHERE ${FENCE}`;

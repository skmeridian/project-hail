import { randomUUID } from "node:crypto";

import { claimNext } from "./claimSql.js";
import type { Db, Queryable } from "./db.js";
import { isUniqueViolation } from "./dbErrors.js";
import { JOB_COLUMNS, clipError, fenceParams, isJobId, requeueLimitOutcome } from "./jobRow.js";
import { REASON_ATTEMPTS_EXHAUSTED, REASON_CLAIMS_ABANDONED, exhaustedOutcome } from "./jobRow.js";
import { REASON_QUEUED_TWIN, REASON_REQUEUE_LIMIT, parseOutcome } from "./jobRow.js";
import { rowToClaimed, rowToJob, supersededOutcome, terminalState, twinOutcome } from "./jobRow.js";
import type { JobRow } from "./jobRow.js";
import { fencedWrite } from "./ownershipFence.js";
import type { FencedStoreOptions, WriteFence } from "./ownershipFence.js";
import { deadHolder, endRetired, recoverAbandoned, silentWork, staleOrIdle } from "./queueReap.js";
import type { Abandoned } from "./queueReap.js";
import { CLAIM_BY_TOKEN_SQL, CLAIMED_THREAD_INDEX, FENCE } from "./queueSql.js";
import { QUEUED_DEDUPE_INDEX, countReleased, findEnqueued } from "./queueSql.js";
import { insertIfIdle, isEnqueueReplay, releasing } from "./queueSql.js";
import { upsertJob, upsertJobs } from "./queueSql.js";
import { DEFAULT_MAX_ABANDONED_CLAIMS, DEFAULT_MAX_ATTEMPTS } from "./storeTypes.js";
import { DEFAULT_MAX_REQUEUES } from "./storeTypes.js";
import type { ClaimStopReason, JobStoreExt, JobStoreOptions, OnExhausted } from "./storeTypes.js";
import { JOB_KINDS } from "./types.js";
import { readDueJobs } from "./unclaimed.js";
import type { ClaimOptions, ClaimedJob, EnqueueResult, IngestResult } from "./types.js";
import type {
  DueJobs,
  Job,
  JobFilter,
  JobKind,
  JobState,
  Lease,
  NewDelivery,
  NewJob,
} from "./types.js";
import type { Outcome, PayloadMergers, QueueStats, ReapResult, RequeueOptions } from "./types.js";
import type {
  FailOptions,
  IngestAdmission,
  RequeueResult,
  SupersedeGuard,
  ThreadFact,
} from "./types.js";

/** How often one claim call tries again after another claimer won the same thread. */
const MAX_CLAIM_RACES = 12;

/** How many used-up jobs one claim call stops before it reports an empty queue. */
const MAX_STOPPED_PER_CLAIM = 16;

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 1_000;

/** Options for {@link PgJobStore}. */
export interface PgJobStoreOptions extends JobStoreOptions, FencedStoreOptions {
  /**
   * The ownership fence for every write that plans or cancels work: `enqueue`,
   * `enqueueAt`, `supersede`, `supersedeQueued`, and a `finish` or `fail` with
   * follow-up jobs. Ingest, claims, reaping and endings without follow-ups
   * never ask it (`src/core/README.md` says why). A process that only ingests
   * passes a fence that refuses.
   */
  readonly fence: WriteFence;
  /**
   * Builds the notice job(s) for a job that this store stops for good: at a
   * claim, or at one deferral too many. Required: no handler and no worker
   * decided that stop, so nothing else will tell a human; without a notice
   * job it would stop silently.
   */
  readonly onExhausted: OnExhausted;
  /** Source of lease tokens and enqueue ids; must be unique and unguessable. Injected so tests can be deterministic. */
  readonly newToken?: () => string;
}

/**
 * The job queue on Postgres. Safe with any number of workers on any number
 * of hosts: every rule is enforced by the database (unique indexes and fenced
 * updates), never by what a caller remembers. All times are the database's
 * clock, so hosts with skewed clocks agree on what is due and what is stale.
 */
export class PgJobStore implements JobStoreExt {
  readonly transactionalFollowUps = true as const;

  private readonly fence: WriteFence;
  private readonly merges: PayloadMergers;
  private readonly maxRequeues: number;
  private readonly maxAttempts: number;
  private readonly maxAbandonedClaims: number;
  private readonly onExhausted: OnExhausted;
  private readonly newToken: () => string;

  constructor(
    private readonly db: Db,
    options: PgJobStoreOptions,
  ) {
    this.fence = options.fence;
    this.merges = options.payloadMerge ?? {};
    this.maxRequeues = Math.max(0, Math.floor(options.maxRequeues ?? DEFAULT_MAX_REQUEUES));
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
    this.maxAbandonedClaims = Math.max(
      1,
      Math.floor(options.maxAbandonedClaims ?? DEFAULT_MAX_ABANDONED_CLAIMS),
    );
    this.onExhausted = options.onExhausted;
    this.newToken = options.newToken ?? randomUUID;
  }

  /**
   * Replaying is safe: the delivery identity (forge instance and delivery id)
   * makes the second run a recorded duplicate.
   *
   * `admit` runs first, on the transaction: what it writes (the processed
   * object versions) commits with the delivery and the jobs or not at all,
   * and a refusal enqueues nothing. A delivery id that is already recorded
   * was enqueued by the transaction that recorded it, so keeping what
   * `admit` wrote is then correct too.
   */
  ingest(
    delivery: NewDelivery,
    jobs: readonly NewJob[],
    admit?: IngestAdmission,
  ): Promise<IngestResult> {
    return this.db.retry("replay-safe", () =>
      this.db.transaction(async (tx) => {
        if (admit !== undefined && !(await admit(tx))) {
          return { duplicate: true, deliveryId: delivery.deliveryId, jobs: [] };
        }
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
        const enqueued = await upsertJobs(tx, stamped, this.merges, this.newToken);
        return { duplicate: false, deliveryId: delivery.deliveryId, jobs: enqueued };
      }),
    );
  }

  enqueue(job: NewJob): Promise<EnqueueResult> {
    return this.upsert(job, undefined);
  }

  async enqueueIfIdle(job: NewJob, seen: readonly string[], fact?: ThreadFact): Promise<boolean> {
    if (!seen.every(isJobId)) return false;
    const taken = await this.enqueueOnce(job, (tx, enqueueId) =>
      insertIfIdle(tx, job, seen, enqueueId, fact),
    );
    return taken !== null;
  }

  enqueueAt(job: NewJob, availableAt: Date): Promise<EnqueueResult> {
    return this.upsert(job, availableAt);
  }

  /**
   * Every call carries a fresh enqueue id, stored on the row it creates or
   * merges into. When the answer to an attempt is lost, the next attempt
   * first looks that id up and returns what the earlier attempt did. Sending
   * the enqueue again blindly would be wrong: the first row may already have
   * been claimed, and a second insert would then run the work twice.
   *
   * The transaction holds the ownership fence, and the queued twin while the
   * payloads are combined.
   */
  private upsert(job: NewJob, availableAt: Date | undefined): Promise<EnqueueResult> {
    return this.enqueueOnce(job, (tx, enqueueId) =>
      upsertJob(tx, job, availableAt, this.merges, enqueueId),
    );
  }

  private enqueueOnce<T extends EnqueueResult | null>(
    job: NewJob,
    insert: (tx: Queryable, enqueueId: string) => Promise<T>,
  ): Promise<T | EnqueueResult> {
    const enqueueId = this.newToken();
    return this.db.retry("replay-safe", async (attempt) => {
      try {
        if (attempt > 1) {
          const earlier = await findEnqueued(this.db, job.dedupeKey, enqueueId);
          if (earlier !== null) return earlier;
        }
        return await this.db.transaction(async (tx) => {
          await this.fence(tx, job.threadKey);
          return insert(tx, enqueueId);
        });
      } catch (err) {
        // An earlier attempt landed while this one was on its way.
        if (!isEnqueueReplay(err)) throw err;
        const earlier = await findEnqueued(this.db, job.dedupeKey, enqueueId);
        if (earlier === null) throw err;
        return earlier;
      }
    });
  }

  /**
   * One statement picks and claims, under a lock that makes claims run one
   * after another (see `claimSql.ts`). A worker of a previous version does
   * not take that lock; when it wins the same thread, the unique index says
   * so and this claimer looks again.
   *
   * Each call generates a fresh lease token. It is the fence for every later
   * write, and it makes the claim itself replayable: if the connection drops
   * before the answer arrives, the retry first looks for a row claimed with
   * that token instead of claiming a second job.
   */
  async claim(options: ClaimOptions): Promise<ClaimedJob | null> {
    for (let stopped = 0; stopped < MAX_STOPPED_PER_CLAIM; stopped += 1) {
      const row = await this.claimRow(options);
      if (row === null) return null;
      const claimed = rowToClaimed(row);
      if (claimed === null) return null;
      const reason = this.usedUp(row);
      if (reason === null) return claimed;
      await this.stop(claimed, reason);
    }
    return null;
  }

  private async claimRow(options: ClaimOptions): Promise<JobRow | null> {
    const excluded = new Set(options.excludeKinds);
    const kinds = (options.includeKinds ?? JOB_KINDS).filter((kind) => !excluded.has(kind));
    if (kinds.length === 0) return null;
    const { workerId, priorityThreads = [], limits, excludeRepos = [] } = options;
    const token = this.newToken();

    return this.db.retry("replay-safe", async (attempt) => {
      if (attempt > 1) {
        const prior = await this.db.query<JobRow>(CLAIM_BY_TOKEN_SQL, [token, workerId]);
        if (prior.rows[0] !== undefined) return prior.rows[0];
      }
      for (let race = 0; race < MAX_CLAIM_RACES; race += 1) {
        try {
          return await this.db.transaction((tx) =>
            claimNext(tx, { workerId, kinds, priorityThreads, token, limits, excludeRepos }),
          );
        } catch (err) {
          if (!isUniqueViolation(err, CLAIMED_THREAD_INDEX)) throw err;
        }
      }
      return null;
    });
  }

  /**
   * Whether a freshly claimed row may still run. The claim has already
   * counted itself, both in `attempts` and in the step's claim budget, so a
   * row is used up when either count is past its bound.
   */
  private usedUp(row: JobRow): ClaimStopReason | null {
    if (row.attempts > this.maxAttempts) return REASON_ATTEMPTS_EXHAUSTED;
    if ((row.claims ?? 0) > this.maxAbandonedClaims) return REASON_CLAIMS_ABANDONED;
    return null;
  }

  /**
   * Ends a used-up job as failed instead of handing it out, and enqueues its
   * notice jobs in the same transaction. Fenced by the claim just made, so a
   * replay changes nothing. If this process dies first, the claim is reaped
   * and the next claim stops the job: the handler never runs either way.
   */
  private async stop(claimed: ClaimedJob, reason: ClaimStopReason): Promise<void> {
    const fence = fenceParams(claimed.lease);
    if (fence === null) return;
    const limit = reason === REASON_ATTEMPTS_EXHAUSTED ? this.maxAttempts : this.maxAbandonedClaims;
    const outcome = exhaustedOutcome(reason, limit);
    const notices = this.onExhausted(claimed.job, reason);
    await this.db.retry("replay-safe", () =>
      this.db.transaction(async (tx) => {
        const ended = await countReleased(tx, STOP_SQL, [
          ...fence,
          JSON.stringify(outcome),
          outcome.summary,
        ]);
        if (ended > 0) await upsertJobs(tx, notices, this.merges, this.newToken);
      }),
    );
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
      return this.settle(lease, async () => (await countReleased(this.db, END_SQL, params)) > 0);
    }
    return this.settle(lease, () =>
      this.db.transaction(async (tx) => {
        if (!(await this.mayPlan(tx, fence))) return false;
        if ((await countReleased(tx, END_SQL, params)) === 0) return false;
        await upsertJobs(tx, followUps, this.merges, this.newToken);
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
      const state = terminalState(outcome);
      const followUps = options.followUps ?? [];
      const fence = fenceParams(lease);
      if (followUps.length === 0 || fence === null) {
        return this.settle(lease, () => this.end(lease, state, outcome, error));
      }
      // The failure and its notice job are one write: both or neither.
      const params = [...fence, state, JSON.stringify(outcome), state === "failed" ? error : null];
      return this.settle(lease, () =>
        this.db.transaction(async (tx) => {
          if (!(await this.mayPlan(tx, fence))) return false;
          if ((await countReleased(tx, END_SQL, params)) === 0) return false;
          await upsertJobs(tx, followUps, this.merges, this.newToken);
          return true;
        }),
      );
    }
    const delay = Math.max(0, options.delaySeconds ?? 0);
    return this.settle(lease, () =>
      this.backToQueue(lease, () =>
        countReleased(
          this.db,
          releasing(`UPDATE job
           SET state = 'queued', error = $4, available_at = now() + make_interval(secs => $5),
               wait_reason = $6, updated_at = now()
           WHERE ${FENCE}`),
          [...(fenceParams(lease) ?? NO_ROW), error, delay, options.reason ?? null],
        ),
      ),
    );
  }

  requeueWithoutAttempt(lease: Lease, options: RequeueOptions): Promise<RequeueResult> {
    return this.requeueBounded(lease, options);
  }

  /**
   * The answer always describes what is in the row. When the write is sent
   * again after a lost connection, the second run matches nothing and cannot
   * know which branch the first one took, so it reads the row this lease
   * released: a job the first run ended as failed is reported as
   * `exhausted`, never as `requeued`.
   */
  async requeueBounded(lease: Lease, options: RequeueOptions): Promise<RequeueResult> {
    const fence = fenceParams(lease);
    if (fence === null) return "lease-lost";
    const reason = clipError(options.reason);
    return this.db.retry("replay-safe", async (attempt) => {
      const requeued = await this.backToQueue(lease, () =>
        countReleased(
          this.db,
          releasing(`UPDATE job
           SET state = 'queued', attempts = GREATEST(attempts - 1, 0),
               requeues = requeues + CASE WHEN $7::boolean THEN 0 ELSE 1 END,
               error = $4, wait_reason = $4, available_at = $5::timestamptz,
               age_from = CASE WHEN $7::boolean THEN $5::timestamptz ELSE age_from END,
               updated_at = now()
           WHERE ${FENCE} AND ($7::boolean OR requeues < $6)`),
          [...fence, reason, options.availableAt, this.maxRequeues, options.uncounted === true],
        ),
      );
      if (requeued === true) return "requeued";
      if (requeued === "twin") return "superseded";
      // Either the lease is gone or the bound is reached; only the second
      // still matches the fence, and then the job stops here.
      if (options.uncounted !== true && (await this.stopDeferred(fence, options.reason))) {
        return "exhausted";
      }
      if (attempt === 1) return "lease-lost";
      const released = await this.releasedBy(fence);
      if (released === null) return "lease-lost";
      if (released.state === "failed") return "exhausted";
      if (released.state === "done") {
        return released.outcome?.reason === REASON_QUEUED_TWIN ? "superseded" : "lease-lost";
      }
      return "requeued";
    });
  }

  /**
   * Ends a claimed job that was deferred too often and enqueues its notice
   * jobs, in one transaction. The notice is built from the row as it is now,
   * so it follows a thread that was renamed while the job ran. Like the stop
   * at a claim it does not ask for the repository: the ending is a fact, and
   * whoever owns the repository posts the notice. @returns false when the
   * fence did not match.
   */
  private stopDeferred(
    fence: readonly [string, string, string],
    lastReason: string,
  ): Promise<boolean> {
    const outcome = requeueLimitOutcome(lastReason, this.maxRequeues);
    return this.db.transaction(async (tx) => {
      const held = await tx.query<JobRow>(
        `SELECT ${JOB_COLUMNS} FROM job WHERE ${FENCE} FOR UPDATE`,
        fence,
      );
      const row = held.rows[0];
      const job = row === undefined ? null : rowToJob(row);
      if (job === null) return false;
      await countReleased(tx, END_SQL, [
        ...fence,
        "failed",
        JSON.stringify(outcome),
        outcome.summary,
      ]);
      await upsertJobs(tx, this.onExhausted(job, REASON_REQUEUE_LIMIT), this.merges, this.newToken);
      return true;
    });
  }

  /**
   * Replaying is safe: a job that is no longer claimed is simply reported as
   * such. With `expected`, the row must still be the claim the caller saw.
   */
  supersede(jobId: string, reason: string, expected: SupersedeGuard = {}): Promise<boolean> {
    if (!isJobId(jobId)) return Promise.resolve(false);
    const outcome = supersededOutcome(reason);
    return this.db.retry("replay-safe", () =>
      this.db.transaction(async (tx) => {
        const found = await tx.query<{ thread_key: string }>(
          `SELECT thread_key FROM job WHERE id = $1::bigint AND state = 'claimed'`,
          [jobId],
        );
        const row = found.rows[0];
        if (row === undefined) return false;
        await this.fence(tx, row.thread_key);
        const ended = await countReleased(
          tx,
          releasing(`UPDATE job
         SET state = 'done', outcome = $2::jsonb, lease_token = NULL, finished_at = now(),
             updated_at = now()
         WHERE id = $1::bigint AND state = 'claimed'
           AND ($3::int IS NULL OR attempts = $3::int)
           AND ($4::text IS NULL OR lease_token = $4::text)
           AND ($5::text IS NULL OR claimed_by = $5::text)`),
          [
            jobId,
            JSON.stringify(outcome),
            expected.attempt ?? null,
            expected.token ?? null,
            expected.workerId ?? null,
          ],
        );
        return ended > 0;
      }),
    );
  }

  supersedeQueued(threadKey: string, reason: string, kinds?: readonly JobKind[]): Promise<number> {
    const outcome = supersededOutcome(reason);
    return fencedWrite(this.db, this.fence, threadKey, "replay-safe", async (tx) => {
      const result = await tx.query(
        `UPDATE job
         SET state = 'done', outcome = $2::jsonb, finished_at = now(), updated_at = now()
         WHERE thread_key = $1 AND state = 'queued'
           AND ($3::text[] IS NULL OR kind = ANY($3::text[]))`,
        [threadKey, JSON.stringify(outcome), kinds === undefined ? null : [...kinds]],
      );
      return result.rowCount;
    });
  }

  async reap(staleSeconds: number, idleSeconds?: number): Promise<ReapResult> {
    const result = await this.recover(staleOrIdle(staleSeconds, idleSeconds));
    const retired = await this.db.retry("replay-safe", () => endRetired(this.db));
    return retired.length === 0 ? result : { ...result, retired };
  }

  reapDeadHolders(
    hostWorkerIds: readonly string[],
    liveWorkerIds: readonly string[],
  ): Promise<ReapResult> {
    if (hostWorkerIds.length === 0) return Promise.resolve({ requeued: [], superseded: [] });
    return this.recover(deadHolder(hostWorkerIds, liveWorkerIds));
  }

  reapSilent(idleSeconds: number, kinds: readonly JobKind[]): Promise<ReapResult> {
    return this.recover(silentWork(idleSeconds, kinds));
  }

  dueJobs(kinds: readonly JobKind[]): Promise<readonly DueJobs[]> {
    return this.db.retry("replay-safe", () => readDueJobs(this.db, kinds));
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
    const ended = await countReleased(this.db, END_SQL, [
      ...fence,
      state,
      JSON.stringify(outcome),
      state === "failed" ? error : null,
    ]);
    return ended > 0;
  }

  /**
   * Runs a fenced "back to queued" update. When a queued twin already holds
   * the dedupe key the row cannot be queued too; the twin carries the work,
   * so this row ends as superseded. @returns true (queued), "twin" (ended as
   * superseded) or false (the fence did not match).
   */
  private async backToQueue(
    lease: Lease,
    update: () => Promise<number>,
  ): Promise<boolean | "twin"> {
    try {
      return (await update()) > 0;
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
      return (await this.releasedBy(fence)) !== null;
    });
  }

  /**
   * Whether the claim may still plan the thread's next step: the job lease
   * holds, and the ownership fence passes (it throws when it does not). Runs
   * before the ending takes the job row, so the ownership row is locked first.
   */
  private async mayPlan(tx: Queryable, fence: readonly [string, string, string]): Promise<boolean> {
    const held = await tx.query<{ thread_key: string }>(
      `SELECT thread_key FROM job WHERE ${FENCE}`,
      fence,
    );
    const row = held.rows[0];
    if (row === undefined) return false;
    await this.fence(tx, row.thread_key);
    return true;
  }

  /** The row as it is now, if it was released by exactly this lease (see {@link settle}). */
  private async releasedBy(
    fence: readonly [string, string, string],
  ): Promise<{ state: JobState; outcome: Outcome | null } | null> {
    const released = await this.db.query<{ state: JobState; outcome: unknown }>(
      `SELECT state, outcome FROM job
       WHERE id = $1::bigint AND state <> 'claimed' AND claimed_by = $2 AND lease_token = $3`,
      fence,
    );
    const row = released.rows[0];
    return row === undefined ? null : { state: row.state, outcome: parseOutcome(row.outcome) };
  }

  /** Each lease is taken by a write that re-checks it is still abandoned, so replaying is safe. */
  private recover(rule: Abandoned): Promise<ReapResult> {
    return this.db.retry("replay-safe", () => recoverAbandoned(this.db, rule));
  }
}
/** Fence parameters that match no row, for a lease this store cannot honour. */
const NO_ROW = ["0", "", ""] as const;

const END_SQL = releasing(`
  UPDATE job
  SET state = $4, outcome = $5::jsonb, wait_reason = $5::jsonb ->> 'waitedFor', error = $6,
      finished_at = now(), updated_at = now()
  WHERE ${FENCE}`);

/** Ends a job that a claim found used up; the claim's own count is taken back off `attempts`. */
const STOP_SQL = releasing(`
  UPDATE job
  SET state = 'failed', outcome = $4::jsonb, error = $5, attempts = GREATEST(attempts - 1, 0),
      finished_at = now(), updated_at = now()
  WHERE ${FENCE}`);

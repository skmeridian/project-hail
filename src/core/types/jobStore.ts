import type {
  ClaimedJob,
  EnqueueResult,
  IngestResult,
  Job,
  JobKind,
  JobState,
  Lease,
} from "./jobs.js";
import type { Queryable } from "../db.js";
import type { JsonObject } from "./json.js";
import type { NewDelivery, NewJob, Outcome } from "./jobs.js";

/** Most claimed jobs of one repository at a time. */
export interface RepoClaimLimits {
  /**
   * Heavy jobs ({@link HEAVY_KINDS}). One pull request has at most one job in
   * flight, so this is the number of pull requests being measured, scanned,
   * reviewed or fixed right now. Open pull requests that wait for something
   * do not count.
   */
  readonly heavy: number;
  /** Background sync jobs ({@link claimLane} `sync`). */
  readonly sync: number;
}

/**
 * Limits on what may be claimed at the same time, counted over every worker
 * that shares the store. A job left in the queue by a limit keeps its place
 * and spends nothing. Short jobs are never limited here.
 */
export interface ClaimLimits {
  /** Heavy jobs of all repositories together. */
  readonly heavyTotal: number;
  /** For a repository that `perRepo` does not name. */
  readonly defaultRepo: RepoClaimLimits;
  /** By repository key: a thread key without its number (`owner/name`, `owner/name@forge`). */
  readonly perRepo: Readonly<Record<string, RepoClaimLimits>>;
}

/** Options for {@link JobStore.claim}. */
export interface ClaimOptions {
  /** Identity of the claiming worker; unique per process generation. Stored as `claimed_by`. */
  readonly workerId: string;
  /** Claim only these kinds. Omitted means every kind. */
  readonly includeKinds?: readonly JobKind[];
  /** Never claim these kinds (applied after `includeKinds`). */
  readonly excludeKinds?: readonly JobKind[];
  /**
   * Repositories whose jobs stay in the queue, as `job.repo_key` names them.
   * They get no turn, so leaving them costs the others nothing.
   */
  readonly excludeRepos?: readonly string[];
  /**
   * Threads to serve first within their repository; among equals the order is
   * first in, first out. Never across repositories: a priority thread does
   * not take another repository's turn. Every other turn of the repository is
   * plain first in, first out, so its other threads are never starved.
   */
  readonly priorityThreads?: readonly string[];
  /** Omitted: no limit beyond one claimed job per thread. */
  readonly limits?: ClaimLimits;
}

/** How a failed attempt ends: retried later, or failed for good. */
export interface FailOptions {
  /** Human-readable text for the `error` column. Never contains secrets. */
  readonly error: string;
  /** True re-queues the job (keeping the spent attempt); false makes the failure terminal. */
  readonly retry: boolean;
  /** Delay before the retry becomes claimable. Ignored when `retry` is false. */
  readonly delaySeconds?: number;
  /** Stable code of what a retried job waits for, as in {@link RequeueOptions}. Absent for an ordinary retry. */
  readonly reason?: string;
  /** Typed outcome stored for a terminal failure. Defaults to `{kind: "failed"}` with the error as summary. */
  readonly outcome?: Outcome;
  /**
   * Jobs enqueued in the SAME transaction as a terminal failure: the job that
   * posts the one notice. A failed job with no notice behind it leaves a
   * thread with no job, no wait and no notice, so the two are one write.
   * Enqueued only when `retry` is false and the lease still holds.
   */
  readonly followUps?: readonly NewJob[];
}

/** Preconditions for {@link JobStore.supersede}; every given field must match the row. */
export interface SupersedeGuard {
  readonly attempt?: number;
  /** The lease token of the claim the caller observed. */
  readonly token?: string;
  readonly workerId?: string;
}

/** Options for {@link JobStore.requeueWithoutAttempt}. */
export interface RequeueOptions {
  /** When the job becomes claimable again. */
  readonly availableAt: Date;
  /** Stable lowercase reason code for logs, such as `rate-limited` or `runners-paused`. */
  readonly reason: string;
  /** The wait says nothing about the job: it does not count as a deferral, and the bound on them does not end it. The job's age starts again at `availableAt`. */
  readonly uncounted?: boolean;
}

/**
 * How a "not now" re-queue ended.
 *
 * - `requeued`: back in the queue, attempt refunded.
 * - `exhausted`: the job was deferred too many times and was ended as failed
 *   (reason `requeue-limit`) instead. The store enqueued its notice job in
 *   the same transaction, so the caller tells nobody a second time.
 * - `superseded`: a queued twin already carries the work; this row ended quietly.
 * - `lease-lost`: nothing was written; the caller stops.
 */
export type RequeueResult = "requeued" | "exhausted" | "superseded" | "lease-lost";

/** A waiting job that was ended because its kind is one of `RETIRED_JOB_KINDS`. */
export interface RetiredJob {
  readonly jobId: string;
  readonly kind: string;
}

/** What {@link JobStore.reap} and {@link JobStore.reapDeadHolders} did. */
export interface ReapResult {
  /** Jobs put back in the queue. */
  readonly requeued: readonly string[];
  /** Jobs ended as superseded because a queued twin already holds their dedupe key. */
  readonly superseded: readonly string[];
  /** From `reap` only, and only when there were any. The caller logs each as `job.retired`. */
  readonly retired?: readonly RetiredJob[];
}

/** Queue counters for health and `hail jobs`. Never used to make a decision. */
export interface QueueStats {
  readonly byState: Readonly<Record<JobState, number>>;
  /** Queued jobs per kind (kinds with none may be absent). */
  readonly queuedByKind: Readonly<Partial<Record<JobKind, number>>>;
  readonly oldestQueuedAt: Date | null;
}

/** The due and the running jobs of one kind in one repository. For logs, never for a decision. */
export interface DueJobs {
  readonly repo: string;
  readonly kind: JobKind;
  /** Queued jobs whose time has come. */
  readonly due: number;
  /** How many of them wait because another job of their thread is claimed. */
  readonly busy: number;
  /** Claimed jobs, counted over every worker. */
  readonly running: number;
  /** Queued jobs of later that were put back because their agents are paused; not part of `due`. */
  readonly agentsPaused: number;
  /** How long the longest waiting due job that is not `busy` has been due; 0 without one. */
  readonly waitedSeconds: number;
}

/** Filter for {@link JobStore.list}. All conditions are combined with AND. */
export interface JobFilter {
  readonly states?: readonly JobState[];
  readonly kinds?: readonly JobKind[];
  readonly threadKey?: string;
  /** Maximum rows, newest first. The store applies its own cap when omitted. */
  readonly limit?: number;
}

/** A fact about a thread, as a row of the effect ledger. With `head` it is bound to that commit, so `clearHead` removes it. */
export interface ThreadFact {
  readonly kind: string;
  readonly key: string;
  readonly head?: string;
  readonly detail: JsonObject;
}

/**
 * A decision made inside the ingest transaction, on the transaction's own
 * connection: true to enqueue, false to drop the delivery as a duplicate.
 * What it writes through `tx` commits or rolls back together with the
 * delivery and its jobs, which is what makes "record the key and enqueue"
 * one step instead of two.
 */
export type IngestAdmission = (tx: Queryable) => Promise<boolean>;

/**
 * The durable job queue. All state is in the store; any number of workers on
 * any number of hosts may call it concurrently.
 *
 * Invariants every implementation (Postgres and the in-memory fake) upholds:
 *
 * 1. A delivery id is recorded at most once; replaying a delivery enqueues nothing.
 * 2. At most one `queued` row per dedupe key. Enqueueing an existing queued
 *    key merges into that row with the kind's `PayloadMerge` (default
 *    `mergePayloadKeepingMissing`): newer fields win and a field the new
 *    payload lacks is never overwritten or dropped. A `claimed` job may have
 *    one queued twin.
 * 3. At most one `claimed` row per `threadKey`, enforced by the store itself,
 *    not by caller discipline.
 * 4. Every lease-taking method applies only while the lease still matches and
 *    returns `false` otherwise; the caller then stops and writes nothing more.
 */
export interface JobStore {
  /**
   * True when {@link finish} and a terminal {@link fail} store their
   * `followUps` in the same transaction as the ending. A store written
   * against contract v1 accepts the extra argument and silently drops it, so
   * the worker asks for this declaration and refuses to start without it:
   * enqueueing follow-ups in a separate call can leave the follow-ups of a
   * superseded job queued, or a finished job with nothing behind it.
   */
  readonly transactionalFollowUps?: true;

  /**
   * Records a delivery and enqueues its jobs in one transaction. Idempotent on
   * `delivery.deliveryId`: a repeat returns `duplicate: true` and changes nothing.
   *
   * With `admit`, the store calls it exactly once per attempt, inside that
   * same transaction and before it writes anything. When it answers false the
   * result is `duplicate: true` and nothing is enqueued; when the transaction
   * fails, whatever `admit` wrote is undone with it. A store that cannot run
   * `admit` in its transaction must reject the call rather than ignore it.
   */
  ingest(
    delivery: NewDelivery,
    jobs: readonly NewJob[],
    admit?: IngestAdmission,
  ): Promise<IngestResult>;

  /** Enqueues one job, or merges it into the queued row with the same dedupe key. */
  enqueue(job: NewJob): Promise<EnqueueResult>;

  /**
   * Enqueues a job only while nothing has happened on its thread since the
   * caller looked: no job of the thread is queued or claimed, and there is
   * none but those in `seen`, the ids of all jobs of the thread that the
   * caller read. Both are checked in the transaction that inserts, so a job
   * that was queued, claimed and finished in between is noticed too. The ids
   * are compared one by one, because neither an id nor a time of creation
   * says in which order rows became visible.
   *
   * An event that is being stored at the same moment under another key is not
   * seen. Then both jobs are queued, one after the other is claimed, and the
   * second finds what the first did.
   * With `fact`, that is stored as a confirmed effect of the thread in the
   * same transaction: both are there or neither is. One that is there already
   * is left as it is. A store that cannot do that must reject the call.
   * @returns false when it was refused; nothing is stored then.
   */
  enqueueIfIdle(job: NewJob, seen: readonly string[], fact?: ThreadFact): Promise<boolean>;

  /** Like {@link enqueue}, claimable no earlier than `availableAt`. */
  enqueueAt(job: NewJob, availableAt: Date): Promise<EnqueueResult>;

  /**
   * Claims the next runnable job, or returns null when none is runnable now.
   * Never returns a job whose thread already has a claimed job, and never
   * returns the same job to two callers.
   */
  claim(options: ClaimOptions): Promise<ClaimedJob | null>;

  /**
   * Extends the lease. Pass `activityAt` when the work itself made progress
   * (agent output), which is tracked separately from worker liveness. The
   * store does not trust the caller's clock: it clamps `activityAt` to the
   * range from the claim time to its own current time, so a skewed or buggy
   * worker cannot make a hung job look alive.
   * @returns false when the lease is lost.
   */
  heartbeat(lease: Lease, activityAt?: Date): Promise<boolean>;

  /**
   * Ends the job in a terminal state with a typed outcome.
   *
   * `followUps` are enqueued in the SAME transaction as the finish (an
   * outbox), so a crash can never leave a finished job whose next step was
   * lost: either both are stored or neither. When the lease is lost nothing
   * is enqueued. Enqueueing the next step in a separate call after `finish`
   * is deprecated. @returns false when the lease is lost.
   *
   * With follow-ups, a store behind an ownership fence throws
   * `OwnershipLostError` when this instance lost the repository: nothing is
   * written, the job is still claimed, and the caller hands it back
   * ({@link requeueWithoutAttempt}) for the new owner to decide again.
   */
  finish(lease: Lease, outcome: Outcome, followUps?: readonly NewJob[]): Promise<boolean>;

  /**
   * Ends the attempt as failed, retrying or not per `options`. A terminal
   * failure enqueues `options.followUps` in the same transaction; a retry and
   * a lost lease enqueue nothing. Follow-ups need the repository, as in
   * {@link finish}. @returns false when the lease is lost.
   */
  fail(lease: Lease, options: FailOptions): Promise<boolean>;

  /**
   * Puts the job back in the queue and refunds the attempt. Used for "not now"
   * conditions (rate limit, paused runners) that must not consume the retry budget.
   * A store may bound how often one job is deferred; past the bound the job ends as
   * failed instead. @returns what happened to the row, so a stop is never reported as a re-queue.
   */
  requeueWithoutAttempt(lease: Lease, options: RequeueOptions): Promise<RequeueResult>;

  /**
   * Marks a claimed job as superseded so its holder loses the lease on the
   * next heartbeat. Supersede comes before kill: the row changes first, then
   * the holder stops. With `expected` the write applies only while the row
   * still matches, so a decision made on a stale read cannot supersede a
   * later claim of the same job. @returns false when the job was not claimed
   * or did not match `expected`.
   */
  supersede(jobId: string, reason: string, expected?: SupersedeGuard): Promise<boolean>;

  /**
   * Ends queued jobs of a thread as superseded (optionally only some kinds).
   * @returns how many rows were ended.
   */
  supersedeQueued(threadKey: string, reason: string, kinds?: readonly JobKind[]): Promise<number>;

  /**
   * Recovers claimed jobs that stopped making progress. Two independent tests,
   * either of which reaps:
   *
   * - worker liveness: `heartbeatAt` is older than `staleSeconds`;
   * - work liveness, when `idleSeconds` is given: `lastActivityAt` (the claim
   *   time while it is still null) is older than `idleSeconds`. It would
   *   catch a worker whose timer still heartbeats while its handler hangs,
   *   and a healthy job that is quiet for that long too. No caller passes it:
   *   what a handler waits for (an agent, a command, git) has a time limit
   *   of its own.
   *
   * Both ages are measured on the store's clock. Idempotent and safe to run
   * concurrently from several hosts.
   */
  reap(staleSeconds: number, idleSeconds?: number): Promise<ReapResult>;

  /**
   * Recovers claimed jobs held by workers that no longer exist. Considers only
   * jobs whose `claimed_by` EQUALS one of `hostWorkerIds` (the ids this host
   * has issued, as recorded for its worker generations) and is not in
   * `liveWorkerIds`. The match is exact, never a prefix: with prefixes, host
   * `web-1` would also reap the jobs of `web-10`, and one host must never
   * reap another host's work.
   */
  reapDeadHolders(
    hostWorkerIds: readonly string[],
    liveWorkerIds: readonly string[],
  ): Promise<ReapResult>;

  /** Queue counters. */
  stats(): Promise<QueueStats>;

  /**
   * Counts the due jobs of the given kinds and the running jobs of every kind,
   * by repository and kind. It takes no part in claiming and holds no claim back.
   */
  dueJobs(kinds: readonly JobKind[]): Promise<readonly DueJobs[]>;

  /** Lists jobs for operators and tests. */
  list(filter?: JobFilter): Promise<Job[]>;

  /** Reads one job, or null when the id is unknown. */
  get(jobId: string): Promise<Job | null>;
}

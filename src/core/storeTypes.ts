/**
 * Additive store types that the shared contracts in `./types.ts` do not carry
 * yet. Each one extends a contract without changing it, so code written
 * against the contract keeps working; they are meant to be folded into the
 * contracts and then removed from here.
 */
import type { Job, JobKind, JobStore, Lease, NewJob, Outcome, PayloadMergers } from "./types.js";
import type { FailOptions, ReapResult, RequeueOptions } from "./types.js";

/**
 * How a "not now" re-queue ended.
 *
 * - `requeued`: back in the queue, attempt refunded.
 * - `exhausted`: the job was deferred too many times and was ended as failed
 *   (reason `requeue-limit`) instead; a human should be told once.
 * - `superseded`: a queued twin already carries the work; this row ended quietly.
 * - `lease-lost`: nothing was written; the caller stops.
 */
export type RequeueResult = "requeued" | "exhausted" | "superseded" | "lease-lost";

/**
 * The contract's fail options plus the jobs to enqueue with a terminal
 * failure (the job that posts the one notice). They are enqueued in the same
 * transaction as the failure, only when `retry` is false and the lease holds.
 */
export interface FailOptionsWithFollowUps extends FailOptions {
  readonly followUps?: readonly NewJob[];
}

/** {@link JobStore} plus the behaviour the contracts are about to gain. */
export interface JobStoreExt extends JobStore {
  /**
   * Declares that `finish` and a terminal `fail` store their follow-up jobs
   * in the same transaction as the ending. The worker asks for this.
   */
  readonly transactionalFollowUps: true;

  fail(lease: Lease, options: FailOptionsWithFollowUps): Promise<boolean>;

  /**
   * The contract's `finish` with follow-ups, under the name the worker's
   * outbox contract uses: the job ends and the follow-ups are enqueued in ONE
   * transaction. @returns false when the lease is lost; nothing is enqueued then.
   */
  finishWithFollowUps(
    lease: Lease,
    outcome: Outcome,
    followUps: readonly NewJob[],
  ): Promise<boolean>;

  /**
   * Like the contract's `requeueWithoutAttempt`, reporting what happened.
   * Refunded re-queues are counted per job and bounded, so a condition that
   * never clears cannot keep a job circulating for ever.
   */
  requeueBounded(lease: Lease, options: RequeueOptions): Promise<RequeueResult>;

  /**
   * Recovers claimed jobs of the given kinds whose work has made no progress
   * for `idleSeconds` (no activity reported; before the first report, the
   * claim time counts). A worker that still heartbeats for a hung handler or
   * a silent agent keeps the lease alive for {@link JobStore.reap}; this is
   * what makes such a job recoverable. The holder loses its lease and stops.
   */
  reapSilent(idleSeconds: number, kinds: readonly JobKind[]): Promise<ReapResult>;
}

/** Why a claim stopped a job instead of handing it to the worker. */
export type ExhaustedReason = "attempts-exhausted" | "claims-abandoned";

/**
 * Builds the jobs to enqueue when a claim stops a job for good, typically
 * one job that posts the stop notice. They are enqueued in the transaction
 * that ends the job, so a stopped job without its notice cannot exist.
 */
export type OnExhausted = (job: Job, reason: ExhaustedReason) => readonly NewJob[];

/** Tunables shared by the Postgres job store and its in-memory fake. */
export interface JobStoreOptions {
  /** Per-kind payload merges for enqueueing onto a queued twin. */
  readonly payloadMerge?: PayloadMergers;
  /** How many refunded re-queues one job may have before it is stopped. */
  readonly maxRequeues?: number;
  /**
   * How many times one job may be claimed. A claim that finds the attempts
   * used up ends the job as failed (reason `attempts-exhausted`) instead of
   * handing it out. This is what stops a job whose worker dies every time:
   * such a job never reaches the worker's own error handling.
   */
  readonly maxAttempts?: number;
  /**
   * How many claims of one `(thread, head, step)` may end without any write
   * from their holder (the lease was reaped) before the next claim of that
   * step ends its job as failed (reason `claims-abandoned`). The budget
   * outlives the job row, so a fresh job for the same step at the same
   * commit cannot start the loop again.
   */
  readonly maxAbandonedClaims?: number;
  /** Jobs to enqueue, atomically, when a claim stops a job. */
  readonly onExhausted?: OnExhausted;
}

/** Default bound on claims per job. */
export const DEFAULT_MAX_ATTEMPTS = 6;

/** Default bound on claims of one step at one commit that ended without a word from the holder. */
export const DEFAULT_MAX_ABANDONED_CLAIMS = 3;

/** Default bound on refunded re-queues per job. */
export const DEFAULT_MAX_REQUEUES = 48;

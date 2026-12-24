/**
 * Additive store types that the shared contracts in `./types.ts` do not carry
 * yet. Each one extends a contract without changing it, so code written
 * against the contract keeps working; they are meant to be folded into the
 * contracts and then removed from here.
 */
import type { JobKind, JobStore, JsonObject, Lease, NewJob, Outcome } from "./types.js";
import type { RequeueOptions } from "./types.js";

/**
 * Combines the payload of a queued job with the payload of a newer enqueue
 * for the same dedupe key. Pure. The result replaces the queued payload.
 */
export type PayloadMerge = (queued: JsonObject, incoming: JsonObject) => JsonObject;

/**
 * The default merge: fields of the incoming payload win, and a field only the
 * queued payload has is kept. A newer event therefore never erases
 * information it simply did not carry.
 */
export const mergePayloadShallow: PayloadMerge = (queued, incoming) => ({
  ...queued,
  ...incoming,
});

/** Per-kind payload merge functions; kinds not listed use {@link mergePayloadShallow}. */
export type PayloadMergeByKind = Readonly<Partial<Record<JobKind, PayloadMerge>>>;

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

/** {@link JobStore} plus the behaviour the contracts are about to gain. */
export interface JobStoreExt extends JobStore {
  /**
   * Like the contract's `finish`, and in the SAME transaction enqueues
   * `followUps`. Either the job ends and its follow-up work is queued, or
   * neither happens: a job can never finish and leave its thread with nothing
   * queued because the process died between two writes. Nothing is enqueued
   * when the lease is lost.
   */
  finish(lease: Lease, outcome: Outcome, followUps?: readonly NewJob[]): Promise<boolean>;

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
  reapSilent(
    idleSeconds: number,
    kinds: readonly JobKind[],
  ): Promise<{ readonly requeued: readonly string[]; readonly superseded: readonly string[] }>;
}

/** Tunables shared by the Postgres job store and its in-memory fake. */
export interface JobStoreOptions {
  /** Per-kind payload merges for enqueueing onto a queued twin. */
  readonly payloadMerge?: PayloadMergeByKind;
  /** How many refunded re-queues one job may have before it is stopped. */
  readonly maxRequeues?: number;
}

/** Default bound on refunded re-queues per job. */
export const DEFAULT_MAX_REQUEUES = 48;

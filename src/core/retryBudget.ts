import type { Job } from "./types.js";

/**
 * What a retry budget is counted against: one step of the workflow, on one
 * thread, at one head commit. A new head is a new scope, so a head move
 * resets the budget; a new job row for the same step at the same head does
 * not.
 */
export interface RetryScope {
  readonly threadKey: string;
  /** The head commit the work is for. Never empty: work bound to no known commit has no scope. */
  readonly head: string;
  /** The workflow step; by default the job kind. */
  readonly step: string;
}

/** The two counters kept per scope: spent attempts and refunded ("not now") re-queues. */
export type RetryCounter = "attempt" | "not-now";

/**
 * A durable counter per `(thread, head, step)`. It lives in the store, not in
 * the worker, so the budget holds across job rows, workers, hosts and
 * run-once invocations.
 *
 * Reading and spending are separate on purpose: the worker reads the count
 * to decide, makes its lease-fenced write, and spends only when that write
 * was applied. A worker that lost its lease therefore never spends budget
 * for an attempt the store did not record.
 */
export interface RetryBudgetStore {
  /** The current value of the counter (0 when never spent). Changes nothing. */
  read(scope: RetryScope, counter: RetryCounter): Promise<number>;
  /**
   * Atomically adds one to the counter and returns the new value (1 on first
   * use). Two concurrent callers never receive the same value.
   */
  spend(scope: RetryScope, counter: RetryCounter): Promise<number>;
}

/**
 * Reads the head commit a thread is at from the snapshot the host keeps (the
 * thread row, refreshed from the code host), never from a job payload.
 * Returns null when the thread has no known head or the read is not possible.
 */
export interface HeadReader {
  headOf(threadKey: string): Promise<string | null>;
}

/**
 * Resolves the retry scope of a job, or null when the job is bound to no
 * known head commit.
 *
 * Invariants:
 * - The head comes from the snapshot reader. A payload's `headSha` is a hint
 *   written by whoever enqueued the job and may be missing or stale; using it
 *   would let every job without one share a single budget, and let a stale
 *   one keep spending the budget of a head that has moved on.
 * - No head means no scope, never a shared catch-all scope: the caller then
 *   bounds the job by its own lease attempts.
 * - A reader that throws is treated as "no head".
 */
export async function resolveRetryScope(
  job: Pick<Job, "threadKey" | "kind">,
  reader: HeadReader,
  step: string = job.kind,
): Promise<RetryScope | null> {
  let head: string | null;
  try {
    head = await reader.headOf(job.threadKey);
  } catch {
    return null;
  }
  if (typeof head !== "string" || head === "") return null;
  return { threadKey: job.threadKey, head, step };
}

/**
 * How often a stopping worker may interrupt a step at one head before an
 * interrupted attempt counts like any other. Without an end, a worker that is
 * started again and again and stops each time, for example because its log
 * cannot be written, would start an agent each time.
 */
export const INTERRUPTIONS_FREE = 3;

/** Where the interruptions of a job's step are counted, beside its attempts. */
export function interruptionScope(
  job: Pick<Job, "threadKey" | "kind">,
  reader: HeadReader,
): Promise<RetryScope | null> {
  return resolveRetryScope(job, reader, `${job.kind}#interrupted`);
}

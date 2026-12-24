import type { Job } from "./types.js";

/**
 * What a retry budget is counted against: one step of the workflow, on one
 * thread, at one head commit. A new head is a new scope, so a head move
 * resets the budget; a new job row for the same step at the same head does
 * not.
 */
export interface RetryScope {
  readonly threadKey: string;
  /** The head commit the work is for, or an empty string for work bound to no commit. */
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
 */
export interface RetryBudgetStore {
  /**
   * Atomically adds one to the counter and returns the new value (1 on first
   * use). Two concurrent callers never receive the same value.
   */
  spend(scope: RetryScope, counter: RetryCounter): Promise<number>;
}

/** Maps a job to its retry scope. Composition code may replace the default. */
export type RetryScopeOf = (job: Pick<Job, "threadKey" | "kind" | "payload">) => RetryScope;

/**
 * The default scope of a job: its thread, the `headSha` its payload names (an
 * empty string when it names none) and its kind. The payload value only
 * selects a counter; it is never trusted as a fact about the pull request.
 */
export const defaultRetryScope: RetryScopeOf = (job) => {
  const head = job.payload["headSha"];
  return { threadKey: job.threadKey, head: typeof head === "string" ? head : "", step: job.kind };
};

import { redact } from "../util/redact.js";
import { classifyError, TransientError } from "./types.js";
import type { Classification, Outcome } from "./types.js";

/**
 * Numbers that bound retries. Every value has a default in
 * {@link DEFAULT_RETRY_POLICY}; composition code may override them from
 * configuration, never from job payloads.
 */
export interface RetryPolicy {
  /** A transient failure on this attempt or later is terminal. */
  readonly maxAttempts: number;
  /**
   * The same bound for a step that runs an agent. An agent run is paid work
   * with an identical prompt, so it gets one automatic retry per head: the
   * default is 2 attempts. Never raises `maxAttempts`.
   */
  readonly maxAgentAttempts: number;
  /** Backoff grows by this many seconds per spent attempt. */
  readonly backoffStepSeconds: number;
  /** Upper bound of the transient backoff. */
  readonly backoffCapSeconds: number;
  /** Delay for a paused job whose error names no resume time. */
  readonly pausedDelaySeconds: number;
  /** A "not now" re-queue is never sooner than this, so a stale reset time cannot spin the queue. */
  readonly minNotNowDelaySeconds: number;
  /** A "not now" re-queue is never later than this; the condition is simply checked again. */
  readonly maxNotNowDelaySeconds: number;
  /**
   * How long after its creation, or after a wait that is not counted, a job may keep being re-queued without
   * spending an attempt. Past this age "not now" spends attempts like a
   * transient failure, so no job can be refunded forever.
   */
  readonly notNowBudgetSeconds: number;
  /**
   * How many refunded re-queues one `(thread, head, step)` may have, when the
   * caller can count them. Past this "not now" spends attempts as well.
   */
  readonly maxNotNowRequeues: number;
}

/**
 * The defaults: six attempts (two for an agent step), backoff
 * `min(45 s x attempts, 300 s)`, paused jobs wait 30 minutes.
 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 6,
  maxAgentAttempts: 2,
  backoffStepSeconds: 45,
  backoffCapSeconds: 300,
  pausedDelaySeconds: 30 * 60,
  minNotNowDelaySeconds: 5,
  maxNotNowDelaySeconds: 6 * 60 * 60,
  notNowBudgetSeconds: 24 * 60 * 60,
  maxNotNowRequeues: 40,
};

/** Longest error text stored on a job row or put in an outcome summary. */
export const MAX_ERROR_TEXT = 2000;

/**
 * Seconds to wait before retrying after the given spent attempt (1-based).
 * Grows linearly and is capped, so a struggling dependency is not hammered and
 * a retry is never further away than the cap.
 */
export function backoffSeconds(
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): number {
  const spent = Math.max(1, Math.floor(attempt));
  return Math.min(policy.backoffStepSeconds * spent, policy.backoffCapSeconds);
}

/**
 * Human-readable text of a thrown value, redacted and bounded. This is the
 * only path by which an error message reaches a job row, a log line or an
 * outcome, so a secret inside a message never leaves the process.
 */
export function errorText(err: unknown): string {
  let raw: string;
  if (err instanceof Error) {
    raw = err.message === "" ? err.name : `${err.name}: ${err.message}`;
  } else if (typeof err === "string") {
    raw = err;
  } else {
    raw = "non-error value thrown";
  }
  const clean = redact(raw);
  return clean.length > MAX_ERROR_TEXT ? `${clean.slice(0, MAX_ERROR_TEXT)}...` : clean;
}

/**
 * What the worker does with a job whose handler threw.
 *
 * - `retry`: re-queue after `delaySeconds`, keeping the spent attempt.
 * - `requeue`: re-queue at `availableAt` and refund the attempt ("not now").
 * - `fail`: end the job as failed; a human is told once.
 * - `superseded`: end the job quietly; nothing is wrong and no notice is posted.
 * - `replan`: end the job quietly and enqueue `followUp`-style re-planning for
 *   the thread in the same finish (the worker supplies the job); the decision
 *   was made on a stale head, so it is made again from a fresh read.
 * - `lease-lost`: another worker owns the job; write nothing at all.
 */
export type ErrorDisposition =
  | {
      readonly action: "retry";
      readonly delaySeconds: number;
      readonly error: string;
      /** What the job waits for, when it is not simply tried again. */
      readonly reason?: string;
    }
  | {
      readonly action: "requeue";
      readonly availableAt: Date;
      readonly reason: string;
      readonly error: string;
      /** The wait counts against no bound; see `ClassifiedError.uncountedUntil`. */
      readonly uncounted?: true;
    }
  | { readonly action: "fail"; readonly outcome: Outcome; readonly error: string }
  | { readonly action: "superseded"; readonly outcome: Outcome }
  | { readonly action: "replan"; readonly outcome: Outcome; readonly error: string }
  | { readonly action: "lease-lost" };

/** Reason code of the outcome a job ends with when its plan went stale and it is planned again. */
export const REPLAN_REASON = "head-moved";

/** The facts {@link decideAfterError} needs about the job; all come from the claimed row. */
export interface ErrorDecisionInput {
  /**
   * Attempts spent so far, this one included. The caller counts them per
   * `(thread, head, step)` when it has a retry budget ledger, so a fresh job
   * row for the same step at the same head does not get a fresh budget; without
   * one it is the attempt number of the current lease.
   */
  readonly attempt: number;
  /** Refunded re-queues so far in the same scope, this one included, when known. */
  readonly notNowCount?: number;
  /** True when the step runs an agent; it is then bounded by `maxAgentAttempts`. */
  readonly agentStep?: boolean;
  /**
   * When the job row was created, or the end of its last wait that is not
   * counted (`Job.ageFrom`); bounds how long attempts are refunded.
   */
  readonly ageFrom: Date;
  readonly now: Date;
}

/** Whether a transient failure of this attempt ends the job as failed. Pure. */
export function isLastAttempt(
  input: Pick<ErrorDecisionInput, "attempt" | "agentStep">,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): boolean {
  const limit =
    input.agentStep === true
      ? Math.min(policy.maxAttempts, Math.max(1, policy.maxAgentAttempts))
      : policy.maxAttempts;
  return input.attempt >= limit;
}

function spendAttempt(
  input: ErrorDecisionInput,
  policy: RetryPolicy,
  error: string,
  delaySeconds: number,
  exhaustedReason: string,
  waitedFor?: string,
): ErrorDisposition {
  if (isLastAttempt(input, policy)) {
    return {
      action: "fail",
      error,
      outcome: {
        kind: "failed",
        summary: error,
        reason: exhaustedReason,
        ...(waitedFor === undefined ? {} : { waitedFor }),
      },
    };
  }
  return {
    action: "retry",
    delaySeconds,
    error,
    ...(waitedFor === undefined ? {} : { reason: waitedFor }),
  };
}

/** Whether a job that ended with this error waits without being counted (`ClassifiedError.uncountedUntil`). */
export function isUncounted(classified: Classification, now: Date): boolean {
  return (
    classified.retryClass === "paused" &&
    classified.uncountedUntil !== undefined &&
    now.getTime() < classified.uncountedUntil.getTime()
  );
}

/**
 * Decides, from the error's declared class alone, what happens to a job whose
 * handler threw. Pure: no clock, no store, no message matching.
 *
 * Invariants:
 * - An error that declares no valid class is fatal, so a bug can never become
 *   an endless retry loop.
 * - Every path is bounded: transient failures by `maxAttempts` (an agent
 *   step by `maxAgentAttempts`: one automatic retry per head), refunded
 *   re-queues by the job's age (`notNowBudgetSeconds`) and, when counted, by
 *   their number (`maxNotNowRequeues`). A wait that names `uncountedUntil` is
 *   bounded by that time first, and by these after it. The one exception is a
 *   budget that opens again at a stated time (`untilReset`): the operator set
 *   it, it may last a month, and giving up on every job that waits for it would
 *   turn one pause into a failure for each pull request. It is looked at again
 *   every `maxNotNowDelaySeconds` at the latest, so it cannot spin.
 * - A stale plan (`replan`) is never a failure and never a notice. It cannot
 *   spin by itself: each one needs the head to have moved again.
 * - A refunded re-queue is clamped to `[min, max]` delay, so neither a reset
 *   time in the past nor one far in the future can spin or strand the job.
 */
export function decideAfterError(
  err: unknown,
  input: ErrorDecisionInput,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): ErrorDisposition {
  const classified = classifyError(err);
  const error = errorText(err);

  switch (classified.retryClass) {
    case "lease-lost":
      return { action: "lease-lost" };

    case "superseded":
      return {
        action: "superseded",
        outcome: { kind: "superseded", summary: error, reason: "superseded" },
      };

    case "replan":
      return {
        action: "replan",
        error,
        outcome: { kind: "superseded", summary: error, reason: REPLAN_REASON },
      };

    case "transient":
      return spendAttempt(
        input,
        policy,
        error,
        backoffSeconds(input.attempt, policy),
        (err instanceof TransientError ? err.spentReason : undefined) ?? "retries-exhausted",
      );

    case "rate-limited":
    case "paused": {
      const reason =
        classified.retryClass === "paused"
          ? (classified.waitReason ?? "runners-paused")
          : "rate-limited";
      const nowMs = input.now.getTime();
      const fallbackSeconds =
        classified.retryClass === "paused"
          ? policy.pausedDelaySeconds
          : backoffSeconds(input.attempt, policy);
      const wantedSeconds =
        classified.retryAt === undefined
          ? fallbackSeconds
          : Math.ceil((classified.retryAt.getTime() - nowMs) / 1000);
      const delaySeconds = Math.min(
        Math.max(wantedSeconds, policy.minNotNowDelaySeconds),
        policy.maxNotNowDelaySeconds,
      );
      const availableAt = new Date(nowMs + delaySeconds * 1000);
      if (isUncounted(classified, input.now)) {
        return { action: "requeue", availableAt, reason, error, uncounted: true };
      }
      const ageSeconds = (nowMs - input.ageFrom.getTime()) / 1000;
      const overCount =
        input.notNowCount !== undefined && input.notNowCount > policy.maxNotNowRequeues;
      const tooLong = overCount || ageSeconds >= policy.notNowBudgetSeconds;
      const opens = classified.retryClass === "paused" && classified.untilReset === true;
      if (tooLong && !opens) {
        return spendAttempt(input, policy, error, delaySeconds, `${reason}-too-long`, reason);
      }
      return {
        action: "requeue",
        availableAt,
        reason,
        error,
        // The job's own row counts its re-queues too, and a budget may stay used up for a month.
        ...(opens && nowMs < (classified.retryAt?.getTime() ?? 0)
          ? { uncounted: true as const }
          : {}),
      };
    }

    case "fatal":
      return {
        action: "fail",
        error,
        outcome: { kind: "failed", summary: error, reason: "handler-error" },
      };
  }
}

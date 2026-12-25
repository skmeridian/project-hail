/**
 * The retry brake, counted per (thread, head, step).
 *
 * A job row is the wrong thing to count: a re-delivered or re-queued job
 * would get a fresh allowance and a loop could spend for ever. These rules
 * count what was already tried for one step at one head commit, so a new
 * head starts afresh and a stuck head stops with one notice.
 */

/** What is being attempted: one step of the loop for one head of one thread. */
export interface StepKey {
  readonly threadKey: string;
  readonly headSha: string;
  /** The step, for example `review`, `fix` or `resolve`. */
  readonly step: string;
}

/** The idempotency key of a step at a head; a head move yields a new key. */
export function stepKey(key: StepKey): string {
  return `${key.threadKey}:${key.headSha}:${key.step}`;
}

/** Outcome of asking whether a failed step may be tried again. */
export type RetryDecision =
  { readonly kind: "retry" } | { readonly kind: "stop"; readonly noticeKey: string };

/** Automatic retries allowed per (thread, head, step) unless configured otherwise. */
export const DEFAULT_AUTO_RETRIES = 1;

/**
 * Decides whether a step that did not produce a usable result may run again
 * at the same head. One automatic retry by default, then a stop with exactly
 * one notice; the count belongs to the head, so a new commit resets it.
 * Requeues that spend nothing (rate limit, paused runner) are not attempts
 * and must not be counted here.
 */
export function decideRetry(
  key: StepKey,
  attemptsAtHead: number,
  maxAutoRetries: number = DEFAULT_AUTO_RETRIES,
): RetryDecision {
  if (attemptsAtHead <= Math.max(0, maxAutoRetries)) return { kind: "retry" };
  return { kind: "stop", noticeKey: `retry-exhausted:${stepKey(key)}` };
}

/** What the loop achieved for what it spent. */
export interface Efficiency {
  /** Tokens per merged pull request; `null` when none merged. */
  readonly tokensPerMergedPr: number | null;
  /** Tokens per finding closed (fixed and verified); `null` when none closed. */
  readonly tokensPerFindingClosed: number | null;
}

/**
 * The two figures that show whether tokens bought outcomes: tokens per merged
 * pull request and tokens per finding closed. A denominator of zero gives
 * `null`, never zero or infinity, so "nothing achieved" cannot read as "free".
 */
export function efficiency(totals: {
  readonly tokens: number;
  readonly mergedPrs: number;
  readonly findingsClosed: number;
}): Efficiency {
  const per = (count: number): number | null =>
    count > 0 ? Math.round(totals.tokens / count) : null;
  return {
    tokensPerMergedPr: per(totals.mergedPrs),
    tokensPerFindingClosed: per(totals.findingsClosed),
  };
}

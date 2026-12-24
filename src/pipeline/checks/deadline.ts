import type { ChecksConfig } from "./types.js";

/**
 * How long a head may wait for its checks. A deadline belongs to one head:
 * it is data in the wait store, swept by a tick, never an in-process timer.
 */
export interface ChecksDeadline {
  /** The head commit the wait is for. */
  readonly head: string;
  readonly at: Date;
}

/**
 * The deadline for waiting on a head's checks.
 *
 * Invariant: re-evaluating the same head never moves its deadline (a repeated
 * or duplicated job cannot extend a wait forever); a new head starts a new one.
 */
export function deadlineFor(
  existing: ChecksDeadline | null,
  head: string,
  now: Date,
  config: Pick<ChecksConfig, "deadlineMs">,
): ChecksDeadline {
  if (existing !== null && existing.head === head) return existing;
  return { head, at: new Date(now.getTime() + Math.max(0, config.deadlineMs)) };
}

/**
 * The deadline after the host asked for a re-run: the re-run gets a full
 * waiting period of its own. Never moves a deadline earlier.
 */
export function deadlineAfterRerun(
  existing: ChecksDeadline,
  now: Date,
  config: Pick<ChecksConfig, "deadlineMs">,
): ChecksDeadline {
  const at = now.getTime() + Math.max(0, config.deadlineMs);
  return at > existing.at.getTime() ? { head: existing.head, at: new Date(at) } : existing;
}

/** True once the deadline has been reached. An invalid date counts as passed, so a wait cannot hang on bad data. */
export function isPastDeadline(deadline: ChecksDeadline, now: Date): boolean {
  const at = deadline.at.getTime();
  return Number.isNaN(at) || now.getTime() >= at;
}

/**
 * The waits whose deadline has passed, oldest first: what a tick must
 * re-evaluate. Pure and idempotent, so a late, repeated or concurrent tick
 * yields the same list.
 */
export function expiredDeadlines<T extends { readonly deadline: ChecksDeadline }>(
  waits: readonly T[],
  now: Date,
): T[] {
  return waits
    .filter((wait) => isPastDeadline(wait.deadline, now))
    .sort((a, b) => (a.deadline.at.getTime() || 0) - (b.deadline.at.getTime() || 0));
}

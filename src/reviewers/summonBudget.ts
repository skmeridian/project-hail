import type { Sha } from "../forge/types.js";
import type { ExternalVerdict, ReviewerPolicy, SummonReceipt } from "./types.js";

/**
 * What the host should do about one reviewer for one head.
 *
 * - `summon`: ask, as attempt `attempt`.
 * - `wait`: an answer may still come; do nothing.
 * - `settled`: a verdict stands at this head; asking again would be noise.
 * - `exhausted`: no answer and no way left to get one. The host stops and posts one notice.
 */
export type SummonDecision =
  | { readonly action: "summon"; readonly attempt: number }
  | { readonly action: "wait" }
  | { readonly action: "settled" }
  | { readonly action: "exhausted"; readonly reason: string };

/** Inputs of {@link decideSummon}. */
export interface SummonState {
  readonly policy: ReviewerPolicy;
  readonly head: Sha;
  /** Every receipt the host stored for this reviewer; other heads are ignored. */
  readonly receipts: readonly SummonReceipt[];
  /** The reviewer's verdict for `head` since the newest receipt (or ever, when there is none). */
  readonly verdict: ExternalVerdict;
  /** Whether the silence window has passed since the newest receipt. */
  readonly silent: boolean;
}

/** Highest attempt number already used for `head`. 0 when the reviewer was never asked about it. */
export function summonsUsed(receipts: readonly SummonReceipt[], head: Sha): number {
  return receipts.reduce((max, r) => (r.head === head ? Math.max(max, r.attempt) : max), 0);
}

/**
 * Decides whether to ask a reviewer (again). Pure.
 *
 * The budget is per head: a new head starts at attempt 1, and a reviewer is
 * never asked more than `maxSummonsPerHead` times about one commit. A standing
 * verdict is never asked over. A reviewer that reviews every push by itself is
 * never summoned; it is waited for until it declines or falls silent.
 */
export function decideSummon(state: SummonState): SummonDecision {
  const { policy, verdict, silent } = state;
  if (verdict.kind === "approved" || verdict.kind === "changes") return { action: "settled" };
  // Asking again cannot make an unavailable review available; a person has to change the set-up.
  if (verdict.kind === "unavailable") return { action: "exhausted", reason: verdict.reason };
  if (verdict.kind === "declined" && !verdict.retryable) {
    return { action: "exhausted", reason: verdict.reason };
  }

  const unanswered = verdict.kind === "declined" || silent;
  const why = verdict.kind === "declined" ? verdict.reason : "the reviewer did not answer in time";
  if (policy.autoReviewsOnPush) {
    return unanswered ? { action: "exhausted", reason: why } : { action: "wait" };
  }

  const used = summonsUsed(state.receipts, state.head);
  if (used > 0 && !unanswered) return { action: "wait" };
  if (used >= policy.maxSummonsPerHead) {
    return {
      action: "exhausted",
      reason:
        used === 0
          ? "this reviewer may not be summoned (maxSummonsPerHead is 0)"
          : `${why}, after ${String(used)} request(s) for this commit`,
    };
  }
  return { action: "summon", attempt: used + 1 };
}

/** True when {@link decideSummon} could still ask again: the `canSummonAgain` input of chain evaluation. */
export function canSummonAgain(
  policy: ReviewerPolicy,
  receipts: readonly SummonReceipt[],
  head: Sha,
): boolean {
  return !policy.autoReviewsOnPush && summonsUsed(receipts, head) < policy.maxSummonsPerHead;
}

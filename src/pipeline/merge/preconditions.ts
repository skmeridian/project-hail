import {
  alreadyDone,
  budget,
  draft,
  mergeable,
  queue,
  strategy,
  upToDate,
  window,
} from "./conditionsForge.js";
import {
  checks,
  consent,
  external,
  hold,
  killSwitch,
  pullRequest,
  review,
  security,
  settled,
  threads,
} from "./conditionsReview.js";
import type { MergePrecondition, PreconditionContext } from "./refusal.js";
import type { MergeRefusal } from "./types.js";

export type { MergePrecondition, PreconditionContext } from "./refusal.js";

/**
 * The conditions of a merge, in the order they are checked. The first one
 * that does not hold decides. A pull request that is already merged or
 * closed ends quietly first; then consent, so that nothing, not even a
 * notice, happens on a pull request nobody opted in.
 */
export const MERGE_PRECONDITIONS: readonly MergePrecondition[] = [
  settled,
  consent,
  pullRequest,
  killSwitch,
  hold,
  review,
  external,
  threads,
  checks,
  security,
  mergeable,
  draft,
  upToDate,
  budget,
  window,
  strategy,
  queue,
  alreadyDone,
];

/**
 * Whether a pull request may merge right now: null when every condition
 * holds, otherwise the first refusal.
 *
 * This is THE merge-eligibility rule, re-exported from the pipeline contract
 * (`src/pipeline/types.ts`). Gate, merge, reconcile and re-drive must all ask
 * it, on freshly read facts, rather than keep rules of their own.
 *
 * Invariants: every condition is evaluated on the facts passed in, never on
 * remembered state; a fact that could not be read is a refusal, never a pass;
 * review, external review, checks and the security scan count only when they
 * name the expected head.
 */
export function mergeEligibility(ctx: PreconditionContext): MergeRefusal | null {
  for (const precondition of MERGE_PRECONDITIONS) {
    const result = precondition.check(ctx);
    if (result !== null) return result;
  }
  return null;
}

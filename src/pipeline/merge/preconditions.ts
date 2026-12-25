import {
  alreadyDone,
  killSwitch,
  pullRequest,
  queue,
  strategy,
  window,
} from "./conditionsForge.js";
import { eligible } from "./eligibility.js";
import type { MergePrecondition, PreconditionContext } from "./refusal.js";
import type { MergeRefusal } from "./types.js";

export type { MergePrecondition, PreconditionContext } from "./refusal.js";

/**
 * The conditions of a merge, in the order they are checked. The first one
 * that does not hold decides.
 *
 * The gate's answer comes first: whether the pull request may merge is
 * decided there and only there, so without consent nothing happens here, not
 * even a notice. What follows is what only the merge knows: that the pull
 * request is still the one the gate looked at, the operator's stop, merge
 * windows, the strategy and mode, the merge queue, and a request already made.
 */
export const MERGE_PRECONDITIONS: readonly MergePrecondition[] = [
  eligible,
  pullRequest,
  killSwitch,
  window,
  strategy,
  queue,
  alreadyDone,
];

/**
 * Whether the merge may be carried out right now: null when the gate passed
 * for the expected head and every merge-specific condition holds, otherwise
 * the first refusal.
 *
 * Invariants: eligibility is never computed here; it is `facts.eligibility`,
 * the result of the one rule (`universalGate`) on a fresh snapshot. A blocked
 * gate result is always a refusal, and a fact that could not be read is a
 * refusal, never a pass.
 */
export function mergeRefusal(ctx: PreconditionContext): MergeRefusal | null {
  for (const precondition of MERGE_PRECONDITIONS) {
    const result = precondition.check(ctx);
    if (result !== null) return result;
  }
  return null;
}

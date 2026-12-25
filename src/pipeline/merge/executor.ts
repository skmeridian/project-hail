import type { Notice, Readable } from "../types.js";
import type { MergeAfter, MergeCallOutcome, MergeEffectState } from "./result.js";
import type { MergeFacts, MergePlan } from "./types.js";

/**
 * What the merge handler supplies to carry out a plan. Every member is an IO
 * boundary; the decisions between the calls are the pure functions of this
 * module.
 *
 * The order the handler must follow:
 * 1. `effectState`, then `resumeMerge`: plan, confirm by read, or stop.
 * 2. `readFacts` (fresh), then `planMerge`. `readFacts` is built with
 *    `mergeFactsReader` from the gate that evaluated the pull request
 *    (`gateForMerge`), so it takes a new snapshot and asks that same
 *    predicate list. A refusal ends here with at most one notice.
 * 3. `reserveEffect`, then `markAttempted` immediately before the call.
 * 4. Exactly one of `merge`, `armAutoMerge`, `enqueue`, `markReady` (none for `dry-run`).
 * 5. `readAfter`, then `interpretMergeResult`: `confirmEffect`, `releaseEffect`, or leave it attempted and come back.
 * 6. Only after a confirmed merge: `deleteBranch` if `decideBranchDeletion` says so on a fresh read, and the follow-up jobs.
 *
 * Implementations never throw to signal an outcome they can describe: a call
 * that got no usable answer returns `unknown`, a failed read returns an
 * unreadable value.
 */
export interface MergeExecutorDeps {
  /** The effect record for (thread, head, merge). */
  effectState(effectKey: string): Promise<MergeEffectState>;
  /** Records the intent. Returns false when another job holds it. */
  reserveEffect(effectKey: string): Promise<boolean>;
  /** Records that the call is about to be sent. From here on the outcome is unknown until read. */
  markAttempted(effectKey: string): Promise<void>;
  confirmEffect(effectKey: string): Promise<void>;
  /** Only after a read showed that nothing was written. */
  releaseEffect(effectKey: string): Promise<void>;

  /** Reads every fact again, immediately before the decision. Build it with `mergeFactsReader`. */
  readFacts(): Promise<MergeFacts>;
  /** Re-reads the pull request after the call. */
  readAfter(): Promise<Readable<MergeAfter>>;

  /** Merges with the plan's strategy, message and expected head. */
  merge(plan: MergePlan): Promise<MergeCallOutcome>;
  armAutoMerge(plan: MergePlan): Promise<MergeCallOutcome>;
  enqueue(plan: MergePlan): Promise<MergeCallOutcome>;
  /** Marks the pull request ready for a person to merge (status, label or comment). */
  markReady(plan: MergePlan): Promise<MergeCallOutcome>;

  /** Deletes the head branch. Called only when `decideBranchDeletion` says so on a fresh read. */
  deleteBranch(branch: string): Promise<void>;
  /** Posts a notice once per (reason, head). */
  postNotice(notice: Notice): Promise<void>;
}

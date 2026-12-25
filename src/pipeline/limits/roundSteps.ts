import type { LoopStep } from "../handlers/deps.js";

/**
 * The step names under which finished rounds are spent in the step ledger,
 * one row per `(thread, head, step)`.
 *
 * Invariant: these rows are the only counter of rounds. The handler that ran
 * a round spends it here, the loop governor reads it here, and nobody counts
 * rounds from the verdict log, a thread column or a job. Both sides use
 * these constants, so they cannot drift apart.
 */
export const ROUND_STEPS = {
  /** A review run that handed back an answer, usable or not. */
  review: "review-run",
  /** A fixer run that handed back an answer, usable or not. */
  fix: "fix-run",
  /** An external review that ended in a verdict; several reviewers answering one request are one round. */
  external: "external-run",
  /**
   * A conflict resolution that called a model, once it has started.
   * Only the count over the whole pull request is bounded so far, so the
   * governor refuses every one of them (see `storeGovernor`).
   * The handler of `run.resolve-conflict` does not spend it: it reports each
   * try through `ConflictTries` (`handlers/syncPorts.ts`), which has no store yet.
   */
  update: "update-run",
} as const satisfies Readonly<Record<LoopStep, string>>;

/**
 * The step under which a request to an external reviewer is spent that ended
 * without a verdict: a refusal, silence, or the reviewer's own usage limit.
 * It is not a round, and it has a limit of its own.
 */
export const UNANSWERED_STEP = "external-unanswered";

/**
 * The step under which the host records an update from the base branch that it
 * made by itself, with no conflict and no model call, at the head the update
 * MADE. The handler of `run.update-branch` records it (`updateBranch.ts`).
 * It costs nothing, so it is no round of its own: the governor counts
 * it as an update only when that head was reviewed.
 */
export const CLEAN_UPDATE_STEP = "update-clean";

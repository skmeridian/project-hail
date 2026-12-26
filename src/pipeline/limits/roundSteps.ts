import type { LoopStep } from "../handlers/deps.js";

/**
 * The step names under which finished rounds are spent in the step ledger,
 * one row per `(thread, head, step)`.
 *
 * Invariant: these rows are the only counter of rounds. The handler that ran
 * a round spends it here, the loop governor reads it here, and nobody counts
 * rounds from the verdict log, a thread column or a job. Both sides use
 * these constants, so they cannot drift apart. Conflict resolutions are not
 * here: they are counted per file, in `ConflictTries`.
 */
export const ROUND_STEPS = {
  /** A review run that handed back an answer, usable or not. */
  review: "review-run",
  /** A fixer run that handed back an answer, usable or not. */
  fix: "fix-run",
  /** An external review that ended in a verdict; several reviewers answering one request are one round. */
  external: "external-run",
} as const satisfies Readonly<Record<Exclude<LoopStep, "update">, string>>;

/**
 * The step under which a request to an external reviewer is spent that ended
 * without a verdict: a refusal, silence, or the reviewer's own usage limit.
 * It is not a round, and it has a limit of its own.
 */
export const UNANSWERED_STEP = "external-unanswered";

/**
 * The step under which a fixer run is spent once more when the host could not
 * judge its commit: a check could not run, or fails without the fix too. The
 * run stays counted as `fix-run`, which numbers its records, and the governor
 * takes these off: a fault of the host or the base costs the fixer no round.
 */
export const UNJUDGED_FIX_STEP = "fix-unjudged";

/**
 * The step under which the host records an update from the base branch that it
 * made by itself, with no conflict and no model call, at the head the update
 * MADE. The handler of `run.update-branch` must record it; none does yet.
 * It costs nothing, so it is no round of its own: the governor counts
 * it as an update only when that head was reviewed.
 */
export const CLEAN_UPDATE_STEP = "update-clean";

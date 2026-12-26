import type { QueueRemovalReason } from "../../forge/types.js";

/** A failed check of the queue's commit, as far as a re-run is decided on it. */
export interface RerunCandidate {
  /** Names the run to start again. Absent: it cannot be. */
  readonly pipelineId?: string;
  /** `failedOutsideCode` of its output. */
  readonly outsideCode: boolean;
}

/** What {@link decideRerun} decides from, all read just now. */
export interface RerunInput {
  readonly reason: QueueRemovalReason;
  /** Null: the checks could not be read. */
  readonly failed: readonly RerunCandidate[] | null;
  /** Whether a check at that commit is still running. */
  readonly running: boolean;
  /** Re-runs already asked for at this head, over every commit the queue built for it. */
  readonly rounds: number;
  /** When the last one for THIS commit of the queue was asked for. Null: none was. */
  readonly lastAt: Date | null;
  /** Since when this eviction waits. Null: it does not wait yet. */
  readonly since: Date | null;
  readonly now: Date;
  readonly settings: RerunSettings;
}

/** The bounds of re-runs, and whether they are possible at all. */
export interface RerunSettings {
  /** `checks.rerun.infrastructure`. */
  readonly maxRounds: number;
  /** `checks.wait_timeout`. */
  readonly waitMs: number;
  /** Whether the code host can start a run again and the operator allowed it. */
  readonly possible: boolean;
}

/**
 * What a finished eviction says about re-runs:
 * `none` nothing, `passed` on a second run, failed `again`, `unfinished` in
 * time, or `unavailable`, where a re-run was due and is not possible.
 */
export type RerunNote = "none" | "passed" | "again" | "unfinished" | "unavailable";

/** The next step for an evicted pull request. */
export type RerunStep =
  | { readonly kind: "tell"; readonly note: RerunNote }
  | { readonly kind: "wait" }
  | { readonly kind: "rerun"; readonly runs: readonly string[] };

/** For this long after a request the old results may still be the ones that are listed. */
export const RERUN_SETTLES_MS = 2 * 60_000;

/**
 * Whether failed checks of a merge queue are run again, waited for, or told
 * to a person. Pure.
 *
 * Invariants:
 * - A run is started again only when EVERY failed check failed outside the
 *   code; one real failure is told at once.
 * - Rounds are bounded per head over all commits the queue built for it, and
 *   the wait by `waitMs` from its start; a new round does not extend it.
 * - "Passed" and "again" are only said of the commit that was run again.
 *   "Passed" needs more: after the re-run, every check finished and none failed.
 * - It decides about running a commit again. It never puts one back in the queue.
 */
export function decideRerun(input: RerunInput): RerunStep {
  const { failed, running, rounds, lastAt, since, settings } = input;
  const now = input.now.getTime();
  const late = since !== null && now - since.getTime() >= settings.waitMs;
  const settled = lastAt === null || now - lastAt.getTime() >= RERUN_SETTLES_MS;
  const asked = lastAt !== null;
  const waitOr = (note: RerunNote): RerunStep => (late ? { kind: "tell", note } : { kind: "wait" });

  if (asked && (failed === null || !settled)) return waitOr("unfinished");
  if (input.reason !== "checks-failed" && input.reason !== "checks-timed-out") {
    return { kind: "tell", note: "none" };
  }
  if (failed === null) return { kind: "tell", note: "none" };
  if (failed.length === 0) {
    if (!asked) return { kind: "tell", note: "none" };
    return running ? waitOr("unfinished") : { kind: "tell", note: "passed" };
  }
  if (failed.some(({ outsideCode }) => !outsideCode)) {
    return { kind: "tell", note: asked ? "again" : "none" };
  }
  if (rounds >= settings.maxRounds) return { kind: "tell", note: asked ? "again" : "none" };
  const runs = failed.flatMap(({ pipelineId }) => (pipelineId === undefined ? [] : [pipelineId]));
  if (!settings.possible || runs.length < failed.length) {
    return { kind: "tell", note: "unavailable" };
  }
  // A run that is not finished cannot be started again.
  if (running) return waitOr(asked ? "again" : "none");
  if (late) return { kind: "tell", note: asked ? "again" : "none" };
  return { kind: "rerun", runs: [...new Set(runs)].sort() };
}

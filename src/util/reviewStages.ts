/**
 * Whether a review stage runs and whether its verdict blocks a merge.
 * `required`: it runs and the gate needs its pass. `advisory`: it runs and
 * its verdict is posted, but does not block. `off`: it never runs.
 */
export type ReviewStageMode = "required" | "advisory" | "off";

/** Which review stages run for one repository, and whether each blocks a merge. */
export interface ReviewStages {
  readonly internal: ReviewStageMode;
  readonly external: ReviewStageMode;
}

/**
 * True when at least one review stage is `required`, that is, when a pull
 * request cannot merge without a passing review.
 *
 * This is the one place that answers the question. The merge gate, the
 * configuration loader, `hail config check` and the handlers all call it;
 * none of them may derive it from anything else (a reviewer list, a missing
 * verdict). An `advisory` stage does not count: its verdict blocks nothing.
 */
export function anyReviewRequired(stages: ReviewStages): boolean {
  return stages.internal === "required" || stages.external === "required";
}

/**
 * True when a merge Hail would write itself must be refused because nothing
 * reviewed the change: no stage is `required`, the merge mode writes the
 * merge (`mergeWrites`, false for `manual` and `dry-run`), and the operator
 * has not allowed it in as many words (`allowUnreviewed`).
 *
 * Invariant: fails closed. Only an explicit `true` allows, and only an
 * explicit `false` says the mode writes nothing.
 */
export function unreviewedMergeRefused(
  stages: ReviewStages,
  merge: {
    readonly allowUnreviewed?: boolean | undefined;
    readonly mergeWrites?: boolean | undefined;
  },
): boolean {
  return (
    !anyReviewRequired(stages) && merge.mergeWrites !== false && merge.allowUnreviewed !== true
  );
}

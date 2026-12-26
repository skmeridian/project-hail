import type { HailConfig, RepoConfig } from "./types.js";
import type { ReviewStageMode, ReviewStages } from "../util/reviewStages.js";

export { anyReviewRequired, unreviewedMergeRefused } from "../util/reviewStages.js";
export type { ReviewStageMode, ReviewStages } from "../util/reviewStages.js";

/** The settings {@link reviewStagesOf} reads. */
export interface ReviewStageSettings {
  readonly review: {
    readonly internal?: ReviewStageMode | undefined;
    readonly external?: ReviewStageMode | undefined;
    readonly enabled: boolean;
  };
  readonly external_review: { readonly reviewers: readonly string[] };
}

/**
 * Settles which review stages run, from configuration alone.
 *
 * Internal: `review.internal`, else `required`, or `off` when the older
 * `review.enabled` is false. External: `review.external`, else `required`
 * when a reviewer chain is configured and `off` when none is.
 *
 * Invariant: the answer never depends on a verdict. A stage is skipped
 * because configuration says so, never because its verdict is missing.
 */
export function reviewStagesOf(settings: ReviewStageSettings): ReviewStages {
  const { review } = settings;
  return {
    internal: review.internal ?? (review.enabled ? "required" : "off"),
    external:
      review.external ?? (settings.external_review.reviewers.length > 0 ? "required" : "off"),
  };
}

/** The reviewers of type `agent` that a repository's external review uses. Empty when the stage is off. */
export function agentReviewersOf(
  config: Pick<HailConfig, "reviewers">,
  repo: RepoConfig,
): readonly string[] {
  if (reviewStagesOf(repo).external === "off") return [];
  return repo.external_review.reviewers.filter((id) => config.reviewers[id]?.type === "agent");
}

/**
 * Whether an agent that wrote the change may do its external review: the
 * reviewer's `distinct_from_fixer`, except that a review the merge gate
 * counts always comes from another agent. An author's own pass is no second
 * opinion, so `prefer` and `off` hold only while the stage is advisory.
 */
export function externalFixerRule<Rule extends string>(
  external: ReviewStageMode,
  configured: Rule,
): Rule | "require" {
  return external === "required" ? "require" : configured;
}

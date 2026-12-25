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

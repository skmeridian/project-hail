import { configFor } from "../../config/resolve.js";
import { reviewStagesOf } from "../../config/reviewStages.js";
import type { ReviewStageMode } from "../../config/reviewStages.js";
import type { HailConfig } from "../../config/types.js";

/** What the handlers and the gate need to know about the review stages of one repository. */
export interface ReviewStagePolicy {
  /** The internal (agent) review: `required`, `advisory` or `off`. */
  readonly internal: ReviewStageMode;
  /** The external review chain: `required`, `advisory` or `off`. */
  readonly external: ReviewStageMode;
  /** True when the operator allowed merging with both stages off. */
  readonly allowUnreviewedMerge: boolean;
}

/**
 * Which review stages run for a repository and whether each blocks a merge.
 * Returns undefined for a repository that is not listed: it is never acted on.
 *
 * Invariant: the stages come from configuration only. The gate requires a
 * verdict exactly when a stage is `required`; it must never read a missing
 * verdict as "this stage is off".
 */
export function toReviewStages(config: HailConfig, repo: string): ReviewStagePolicy | undefined {
  const settings = configFor(config, repo);
  if (settings === undefined) return undefined;
  return { ...reviewStagesOf(settings), allowUnreviewedMerge: settings.merge.allow_unreviewed };
}

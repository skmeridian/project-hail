import { configFor } from "../../config/resolve.js";
import { reviewStagesOf } from "../../config/reviewStages.js";
import type { ReviewStageMode } from "../../config/reviewStages.js";
import type { HailConfig } from "../../config/types.js";
import type { GateConfig } from "../../pipeline/gate/inputs.js";

/** What the handlers and the gate need to know about the review stages of one repository. */
export interface ReviewStagePolicy {
  /** The internal (agent) review: `required`, `advisory` or `off`. */
  readonly internal: ReviewStageMode;
  /** The external review chain: `required`, `advisory` or `off`. */
  readonly external: ReviewStageMode;
  /** True when the operator allowed merging while no stage is `required`. */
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

/**
 * The review part of a repository's gate settings, for the base the merge
 * policy is layered on (`gateConfigForMerge`). Undefined for a repository
 * that is not listed.
 *
 * Invariant: the gate's stage requirements are exactly `reviewStagesOf`;
 * there is no second derivation. A failed required check goes to the fixer
 * only where the repository has one; elsewhere the gate tells a person.
 */
export function toGateReviewConfig(
  config: HailConfig,
  repo: string,
):
  | Pick<GateConfig, "internalReview" | "externalReview" | "allowUnreviewed" | "fixOnRedChecks">
  | undefined {
  const stages = toReviewStages(config, repo);
  if (stages === undefined) return undefined;
  return {
    internalReview: stages.internal,
    externalReview: stages.external,
    allowUnreviewed: stages.allowUnreviewedMerge,
    fixOnRedChecks: configFor(config, repo)?.fix.enabled ?? false,
  };
}

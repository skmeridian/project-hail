import type { JobKind } from "../../core/types.js";

import { externalReviewHandler } from "./externalReview.js";
import type { HandlerFactory } from "./registry.js";
import type { StageDeps } from "./stageKit.js";

/**
 * The factories of the stage handlers, for `registerHandlers(deps, factories)`.
 *
 * Invariant: a stage handler is built only from a complete {@link StageDeps}
 * bundle, so composition cannot register one without supplying the verdict
 * log and the reviewer set-up it decides from.
 */
export function stageFactories(deps: StageDeps): Partial<Record<JobKind, HandlerFactory>> {
  return {
    // The governor is the registry's, which also announces its warnings.
    "run.external-review": ({ loopGovernor }) => externalReviewHandler({ ...deps, loopGovernor }),
  };
}

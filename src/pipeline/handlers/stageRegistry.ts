import type { JobKind } from "../../core/types.js";

import { externalReviewHandler } from "./externalReview.js";
import type { HandlerFactory } from "./registry.js";
import { gateHandler } from "./gate.js";
import type { GateDeps } from "./gateFacts.js";

/**
 * The factories of the stage handlers, for `registerHandlers(deps, factories)`.
 *
 * Invariant: a stage handler is built only from a complete {@link GateDeps}
 * bundle, so composition cannot register one without supplying the verdict
 * log, the reviewer set-up, the gate and the fact sources they decide from.
 */
export function stageFactories(deps: GateDeps): Partial<Record<JobKind, HandlerFactory>> {
  return {
    // The governor is the registry's, which also announces its warnings.
    "run.external-review": (kit) =>
      externalReviewHandler({ ...deps, loopGovernor: (question) => kit.loopGovernor(question) }),
    "run.merge": () => gateHandler(deps),

import type { JobKind } from "../../core/types.js";

import { externalReviewHandler } from "./externalReview.js";
import type { HandlerFactory } from "./registry.js";
import { gateHandler } from "./gate.js";
import type { GateDeps } from "./gateFacts.js";
import { mergeHandler } from "./merge.js";

/**
 * The factories of the stage handlers, for `registerHandlers(deps, factories)`.
 *
 * Invariant: a stage handler is built only from a complete {@link GateDeps}
 * bundle, so composition cannot register one without supplying the verdict
 * log, the reviewer set-up, the gate and the fact sources they decide from.
 */
export function stageFactories(deps: GateDeps): Partial<Record<JobKind, HandlerFactory>> {
  return {
    "run.external-review": () => externalReviewHandler(deps),
    "run.merge": () => gateHandler(deps, mergeHandler(deps)),
  };
}

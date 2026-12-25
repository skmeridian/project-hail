import type { HandlerDeps } from "../../pipeline/handlers/deps.js";

/** No loop governor is composed, so nothing can say whether another round is within the limits. */
export class LoopGovernorUnavailableError extends Error {
  constructor() {
    super("no loop governor is composed in this build, so no review or fix round is started");
    this.name = "LoopGovernorUnavailableError";
  }
}

/**
 * Stand-in for the loop governor until the store-backed one is composed
 * (`ComposeWorkerOptions.loopGovernor` takes it).
 *
 * Invariant: it never answers. A governor that throws stops the job that
 * asked, with the failure notice every failed job gets, so a loop without a
 * working bound is a loop that does not run.
 */
export const unavailableGovernor: HandlerDeps["loopGovernor"] = () =>
  Promise.reject(new LoopGovernorUnavailableError());

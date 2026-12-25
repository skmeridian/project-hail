import type { MergeStepPorts } from "../../pipeline/handlers/gateFacts.js";

/** Thrown when the external review, the gate or the merge runs in a build that composes none. */
export class MergeStepUnavailableError extends Error {
  constructor(port: string) {
    super(`the external review and the merge gate are not composed in this build (${port})`);
    this.name = "MergeStepUnavailableError";
  }
}

/**
 * Stand-in for the ports of the external review, the gate and the merge
 * until reviewers, the composed gate and its fact sources are wired.
 *
 * Invariant: nothing is summoned, passed or merged through it, and that is
 * never silent. The gate throws: null would tell people to configure a gate
 * that this build could not use, while a throw fails the step with the one
 * notice every failed step gets.
 */
export function unavailableMergeStep(): MergeStepPorts {
  const refuse = (port: string) => (): Promise<never> =>
    Promise.reject(new MergeStepUnavailableError(port));
  const refuseNow = (port: string) => (): never => {
    throw new MergeStepUnavailableError(port);
  };
  return {
    externalReview: refuseNow("reviewers"),
    gateFor: refuseNow("gate"),
    facts: {
      checks: refuse("checks"),
      scans: refuse("scans"),
      budget: refuse("budget"),
      body: refuse("body"),
      trustedIds: refuseNow("trusted accounts"),
      killSwitch: refuse("kill switch"),
    },
  };
}

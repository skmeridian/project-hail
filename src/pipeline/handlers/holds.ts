import type { PullRequest } from "../../forge/types.js";
import { bodyHolds } from "../trust.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";

/** The holds in force on a pull request, by where they stand. */
export interface HoldsInForce {
  /** Reasons of the holds placed by command, from the hold store. */
  readonly byCommand: readonly string[];
  /** Reasons of the hold markers in the description. Untrusted text. */
  readonly inBody: readonly string[];
}

/**
 * Reads every hold in force: those placed by command and those written in the
 * description. The gate and the fixer both ask here, so what holds the merge
 * also holds the fixer.
 *
 * Invariant: fails closed. A store that cannot be read throws. `pull` must
 * have been read just now.
 */
export async function holdsInForce(
  deps: Pick<HandlerDeps, "holds">,
  scope: Pick<Scope, "settings">,
  threadKey: string,
  pull: Pick<PullRequest, "body">,
): Promise<HoldsInForce> {
  const placed = await deps.holds.active(threadKey);
  return {
    byCommand: placed.map((hold) => hold.reason),
    inBody: bodyHolds(pull.body, scope.settings.holdMarker),
  };
}

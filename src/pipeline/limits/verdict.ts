import { clampToBound } from "../../util/limitBounds.js";
import type { LoopState as HandlerLoopState, LoopVerdict } from "../handlers/deps.js";
import type { LoopDecision, LoopStep } from "./loopTypes.js";

/** The governor's name for each step the handlers ask about. */
export const GOVERNOR_STEP: Readonly<Record<HandlerLoopState["step"], LoopStep>> = {
  "internal-review": "review",
  fix: "fix",
  "external-review": "external",
};

/**
 * Turns a governor decision into the verdict the handler kit's
 * `loopGovernor` seam returns. `reason` is the notice's stable code and
 * `detail` its host-written what and why.
 *
 * Invariant: a park always carries an expiry, clamped to the hard ceiling
 * of `park_timeout`, so no thread waits for ever.
 */
export function toLoopVerdict(
  decision: LoopDecision,
  now: Date,
  parkTimeoutMs: number,
): LoopVerdict {
  if (decision.kind === "continue") return { action: "continue" };
  const reason = decision.notice.reason;
  const detail = `${decision.notice.what} ${decision.notice.why}`;
  if (decision.kind === "stop") return { action: "stop", reason, detail };
  const until = new Date(now.getTime() + clampToBound("park_timeout", parkTimeoutMs));
  return { action: "park", reason, detail, until };
}

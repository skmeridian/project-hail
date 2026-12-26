import { clampToBound } from "../../util/limitBounds.js";
import type { LoopVerdict } from "../handlers/deps.js";
import { warningText } from "./loopNotice.js";
import type { LoopDecision } from "./loopTypes.js";

/**
 * The notice kind of a governor stop or park. Every handler that asks the
 * governor uses it, so a limit is never announced as a failed fix.
 */
export function limitNoticeKind(action: "stop" | "park"): "limit-reached" | "limit-parked" {
  return action === "park" ? "limit-parked" : "limit-reached";
}

/**
 * Turns a governor decision into the verdict the handler kit's
 * `loopGovernor` seam returns. `reason` is the notice's stable code and
 * `detail` its host-written what, why and what a person can do: the verdict
 * has no other field for the advice, and only the governor knows whether the
 * limit can still be extended.
 *
 * An `unmeasured` decision has no verdict: the caller throws, so the job is
 * retried and ends with one notice when it never succeeds.
 *
 * Invariant: a park always carries an expiry, clamped to the hard ceiling
 * of `park_timeout`, so no thread waits for ever.
 */
export function toLoopVerdict(
  decision: Exclude<LoopDecision, { kind: "unmeasured" }>,
  now: Date,
  parkTimeoutMs: number,
): LoopVerdict {
  if (decision.kind === "continue") {
    const { lineAllowance } = decision;
    const warning = warningText(
      decision.warnings.flatMap(({ finding }) =>
        // A file that was too long before and did not grow is not this change's doing.
        finding === undefined || finding.preexisting === true ? [] : [finding],
      ),
    );
    return {
      action: "continue",
      ...(lineAllowance === undefined ? {} : { lineAllowance }),
      ...(warning === undefined ? {} : { warning }),
    };
  }
  const reason = decision.notice.reason;
  const { what, why, actions, atCeiling } = decision.notice;
  const detail = [what, why, ...actions].join(" ");
  const said = { reason, detail, ...(atCeiling === true ? { atCeiling } : {}) };
  if (decision.kind === "stop") return { action: "stop", ...said };
  const until = new Date(now.getTime() + clampToBound("park_timeout", parkTimeoutMs));
  return { action: "park", ...said, until };
}

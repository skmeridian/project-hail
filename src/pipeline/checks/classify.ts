import { matchesAny } from "./glob.js";
import type { ChecksConfig, NormalisedCheck } from "./types.js";

/**
 * Why a check is not passing, as far as a rule can tell.
 *
 * - `infrastructure`, `cancelled`, `timed-out`: the run did not get to judge
 *   the code; running it again may.
 * - `flaky`: the check is on the configured flaky list.
 * - `needs-human`: nothing a re-run or a code change will settle.
 * - `real`: everything else; the code is believed to be at fault.
 */
export type FailureClass =
  "infrastructure" | "cancelled" | "timed-out" | "flaky" | "needs-human" | "real";

/** A classification and the rule that produced it (a stable lowercase code for logs). */
export interface FailureClassification {
  readonly class: FailureClass;
  readonly rule: string;
}

/**
 * Classifies one non-passing check by rule, without a model.
 *
 * `log` is the failing job's log when the host has read it, else null. It is
 * untrusted text and is only searched for configured substrings.
 *
 * Invariant: the answer is `real` unless a rule positively says otherwise, so
 * an unrecognised failure is never waved through as noise.
 */
export function classifyFailure(
  check: NormalisedCheck,
  log: string | null,
  config: Pick<ChecksConfig, "flaky" | "infrastructureMarkers">,
): FailureClassification {
  if (check.detail === "action-required") return { class: "needs-human", rule: "action-required" };
  if (check.detail === "unknown-conclusion") {
    return { class: "needs-human", rule: "unknown-conclusion" };
  }
  if (check.state === "cancelled") return { class: "cancelled", rule: "state-cancelled" };
  if (check.state === "timed-out") return { class: "timed-out", rule: "state-timed-out" };
  if (check.state === "skipped" || check.state === "neutral") {
    return { class: "needs-human", rule: `${check.state}-not-accepted` };
  }
  if (log !== null) {
    const lower = log.toLowerCase();
    const markers = config.infrastructureMarkers.map((m) => m.toLowerCase());
    if (markers.some((m) => m !== "" && lower.includes(m))) {
      return { class: "infrastructure", rule: "log-marker" };
    }
  }
  if (matchesAny(config.flaky, check.name)) return { class: "flaky", rule: "flaky-list" };
  return { class: "real", rule: "default" };
}

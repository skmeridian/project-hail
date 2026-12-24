import type { Disposition, Finding, FixResult } from "../types.js";

/** How a fixer's dispositions line up with the findings it was given. */
export interface DispositionCoverage {
  /** Ids of BLOCKER and MAJOR findings the fixer said nothing about, in finding order. */
  readonly unanswered: readonly string[];
  /** Ids the fixer answered that are not among the findings it was given. */
  readonly unknown: readonly string[];
  /** Dispositions that name a known finding, in the fixer's order. */
  readonly answered: readonly Disposition[];
  /** True when every BLOCKER and MAJOR finding has a disposition and none names an unknown finding. */
  readonly complete: boolean;
}

/**
 * Compares a fix result with the findings handed to the fixer.
 *
 * Invariant: silence is not an answer. A blocking finding without a
 * disposition is reported as unanswered, never assumed fixed, and a
 * disposition for a finding the host did not hand over is reported rather
 * than trusted. Dispositions are still only claims; the host verifies them.
 */
export function dispositionCoverage(
  findings: readonly Finding[],
  fix: Pick<FixResult, "dispositions">,
): DispositionCoverage {
  const known = new Set(findings.map((finding) => finding.id));
  const answeredIds = new Set(fix.dispositions.map((item) => item.finding));
  const unanswered = findings
    .filter((finding) => finding.severity !== "MINOR" && !answeredIds.has(finding.id))
    .map((finding) => finding.id);
  const unknown = [...answeredIds].filter((id) => !known.has(id));
  const answered = fix.dispositions.filter((item) => known.has(item.finding));
  return {
    unanswered,
    unknown,
    answered,
    complete: unanswered.length === 0 && unknown.length === 0,
  };
}

import type { Finding, ParsedResult, ReviewResult, Severity, Verdict } from "./types.js";

/** Why a verdict came out the way it did. Stable lowercase codes, usable in logs and notices. */
export type VerdictReason =
  | "clean"
  | "blocking-findings"
  | "no-result"
  | "wrong-head"
  | "changes-without-findings"
  | "truncated-context"
  | "no-reads";

/**
 * What the reviewer was given and what it demonstrably read. The host fills
 * this in from the prompt it built and from the run's tool events; nothing
 * in it comes from the reviewer's own account.
 */
export interface ReviewCoverage {
  /**
   * `full`: the prompt held all material in scope. `truncated`: part of it was
   * cut to fit and marked as cut. `none`: the reviewer was expected to read
   * the material itself.
   */
  readonly supplied: "full" | "truncated" | "none";
  /** Repository-relative files in scope that the prompt did not hold in full. */
  readonly omitted: readonly string[];
  /** Files the run read, from its recorded tool events. `null`: the runner cannot report reads. */
  readonly filesRead: readonly string[] | null;
}

/** Coverage for a review whose prompt held everything in scope. */
export const FULL_COVERAGE: ReviewCoverage = { supplied: "full", omitted: [], filesRead: null };

/** The host's reading of one review. */
export interface VerdictDecision {
  readonly verdict: Verdict;
  readonly reason: VerdictReason;
  /** One host-written sentence. Contains no model text. */
  readonly detail: string;
  /** BLOCKER and MAJOR findings, in the reviewer's order. Empty unless the verdict is `changes`. */
  readonly blocking: readonly Finding[];
  /** MINOR findings. Reported, never blocking. Empty when the verdict is `unparseable`. */
  readonly minor: readonly Finding[];
}

/** True for the severities that make a verdict `changes`. */
export function isBlocking(severity: Severity): boolean {
  return severity === "BLOCKER" || severity === "MAJOR";
}

function unparseable(reason: VerdictReason, detail: string): VerdictDecision {
  return { verdict: "unparseable", reason, detail, blocking: [], minor: [] };
}

function foldPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");
}

/** Why a clean result may not count as a pass given what the reviewer saw, or null when it may. */
function coverageGap(coverage: ReviewCoverage): VerdictDecision | null {
  if (coverage.supplied === "full") return null;
  const read = new Set((coverage.filesRead ?? []).map(foldPath));
  if (coverage.supplied === "none") {
    return read.size > 0
      ? null
      : unparseable("no-reads", "The review passed without reading anything.");
  }
  const unread = coverage.omitted.filter((path) => !read.has(foldPath(path)));
  return coverage.omitted.length > 0 && unread.length === 0
    ? null
    : unparseable(
        "truncated-context",
        "The review passed on truncated context without reading the rest.",
      );
}

/**
 * Derives the verdict of a review from its parsed result and the commit the
 * host asked to have reviewed.
 *
 * Invariants:
 * - A verdict comes only from a valid result block. No block, or an invalid
 *   one, is `unparseable`: the review did not happen, and it is never a pass.
 * - A review binds to a commit. A result naming any other commit than
 *   `expectedHead` is `unparseable` for this head.
 * - Findings decide, in the strict direction only: any BLOCKER or MAJOR
 *   finding makes the verdict `changes` even when the reviewer wrote `pass`.
 * - `pass` needs the reviewer to say `pass` and to list no blocking finding.
 *   A `changes` with nothing blocking gives the fixer nothing to act on and
 *   is `unparseable`, not a pass.
 * - A pass must rest on the material. A reviewer whose context was truncated
 *   passes only if it read every omitted file; one given no context passes
 *   only if it read something. Findings stand regardless: partial context
 *   can show a problem, it cannot show the absence of one.
 */
export function decideVerdict(
  parsed: ParsedResult<ReviewResult>,
  expectedHead: string,
  coverage: ReviewCoverage,
): VerdictDecision {
  if (!parsed.ok) {
    return unparseable("no-result", `The review produced no usable result (${parsed.why}).`);
  }
  const result = parsed.value;
  if (result.head !== expectedHead.trim().toLowerCase()) {
    return unparseable("wrong-head", "The review names a different commit than the one requested.");
  }
  const blocking = result.findings.filter((finding) => isBlocking(finding.severity));
  const minor = result.findings.filter((finding) => !isBlocking(finding.severity));
  if (blocking.length > 0) {
    return {
      verdict: "changes",
      reason: "blocking-findings",
      detail: `The review lists ${String(blocking.length)} blocking finding(s).`,
      blocking,
      minor,
    };
  }
  if (result.verdict === "changes") {
    return unparseable(
      "changes-without-findings",
      "The review asks for changes but lists no blocking finding.",
    );
  }
  const gap = coverageGap(coverage);
  if (gap !== null) return gap;
  return {
    verdict: "pass",
    reason: "clean",
    detail: "The review passed with no blocking finding.",
    blocking: [],
    minor,
  };
}

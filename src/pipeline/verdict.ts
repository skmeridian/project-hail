import type { ReviewCoverage } from "../core/types.js";
import type { Finding, ParsedResult, ReviewResult, Severity, Verdict } from "./types.js";

/** Why a verdict came out the way it did. Stable lowercase codes, usable in logs and notices. */
export type VerdictReason =
  | "clean"
  | "blocking-findings"
  | "no-result"
  | "wrong-head"
  | "changes-without-findings"
  | "uncovered-files"
  | "repaired-pass"
  | "unknown-scope";

/**
 * What a review had to cover, what the prompt held, and what the run
 * demonstrably read. The host fills this in from the diff, from the prompt
 * it built and from the run's recorded tool events; nothing in it comes from
 * the reviewer's own account.
 */
export interface ReviewContext {
  /** Every file the reviewed diff changes. `null`: the host could not list them, and no pass is possible. */
  readonly changedFiles: readonly string[] | null;
  /** Files whose changes the prompt held whole, not cut and not left out. */
  readonly suppliedInFull: readonly string[];
  /**
   * Whether the run that gave the answer was given the change at all. A turn
   * that only puts an unreadable answer into the right form was not.
   */
  readonly heldChange: boolean;
  /** Files the run read, from its recorded tool events. `null`: the runner cannot report reads. */
  readonly filesRead: readonly string[] | null;
}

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

/**
 * Splits the changed files into those the review covered (held whole in the
 * prompt, or read by the run) and those it did not. Paths are compared with
 * `/` separators and without a leading `./`.
 */
export function coverageOf(context: ReviewContext): {
  readonly covered: readonly string[];
  readonly uncovered: readonly string[];
} {
  const seen = new Set([...context.suppliedInFull, ...(context.filesRead ?? [])].map(foldPath));
  const changed = context.changedFiles ?? [];
  return {
    covered: changed.filter((path) => seen.has(foldPath(path))),
    uncovered: changed.filter((path) => !seen.has(foldPath(path))),
  };
}

/** The stored summary of a review's coverage, for the verdict record. */
export function coverageSummary(context: ReviewContext): ReviewCoverage {
  const { covered, uncovered } = coverageOf(context);
  return {
    filesInDiff: context.changedFiles?.length ?? 0,
    filesRead: covered.length,
    truncated: context.changedFiles === null || uncovered.length > 0,
  };
}

/** Why a clean result may not count as a pass given what the reviewer saw, or null when it may. */
function coverageGap(context: ReviewContext): VerdictDecision | null {
  if (context.changedFiles === null) {
    return unparseable("unknown-scope", "The files under review could not be listed.");
  }
  if (!context.heldChange) {
    return unparseable(
      "repaired-pass",
      "Only the run that repaired an unreadable answer said pass, and it was not given the change.",
    );
  }
  const { uncovered } = coverageOf(context);
  return uncovered.length === 0
    ? null
    : unparseable(
        "uncovered-files",
        `The review passed without seeing ${String(uncovered.length)} changed file(s).`,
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
 * - A pass must rest on the whole change. Every changed file must have been
 *   held whole in the prompt or read by the run; reading some other file, or
 *   only some of the changed files, does not make up for the rest. When the
 *   changed files are not known, nothing can pass. Neither can an answer of
 *   a run that was not given the change (`heldChange`). Findings stand
 *   regardless: partial context can show a problem, it cannot show the
 *   absence of one.
 */
export function decideVerdict(
  parsed: ParsedResult<ReviewResult>,
  expectedHead: string,
  context: ReviewContext,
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
  const gap = coverageGap(context);
  if (gap !== null) return gap;
  return {
    verdict: "pass",
    reason: "clean",
    detail: "The review passed with no blocking finding.",
    blocking: [],
    minor,
  };
}

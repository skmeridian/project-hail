/**
 * "Skip the model when a rule decides": the decision tables that run before
 * every agent call.
 *
 * Each function is pure and returns either `{ run: true }` or
 * `{ run: false, reason }`. A skip is logged as `ai.skipped reason=…` so the
 * saving is visible.
 *
 * Fail direction (deliberate): an input the host could not read is passed as
 * `undefined`, and an unreadable input never causes a skip. Skipping a review
 * that was needed is worse than paying for one that was not.
 */
import type { Severity } from "./types.js";

/** The outcome of a skip rule. `reason` is a stable, dotted-free identifier. */
export type AiDecision = { readonly run: true } | { readonly run: false; readonly reason: string };

const RUN: AiDecision = Object.freeze({ run: true });
const skip = (reason: string): AiDecision => ({ run: false, reason });

/** What to do with a pull request whose changed files all fall in one path class. */
export interface PathClass {
  /** Name used in the skip reason, for example `docs`. */
  readonly name: string;
  /** Glob patterns (`*`, `**`, `?`) matched against `/`-separated repository paths. */
  readonly patterns: readonly string[];
  /** `skip`: no AI review for a change confined to this class. `review`: review as usual. */
  readonly review: "skip" | "review";
}

/**
 * Matches a repository path against a glob. `**` crosses directories, `*` and
 * `?` do not. Matching is case-sensitive and accepts `\` as a separator so a
 * path produced on Windows matches the same pattern.
 */
export function matchesGlob(pattern: string, path: string): boolean {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern.charAt(i);
    if (char === "*" && pattern.charAt(i + 1) === "*") {
      const slash = pattern.charAt(i + 2) === "/";
      source += slash ? "(?:.*/)?" : ".*";
      i += slash ? 2 : 1;
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[\\^$.|+()[\]{}]/u, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "u").test(path.replaceAll("\\", "/"));
}

/**
 * The single path class every changed file belongs to, or `null` when the
 * files are spread over classes, match none, or there are no files. The first
 * class whose patterns cover ALL files wins.
 */
export function classifyPaths(
  files: readonly string[],
  classes: readonly PathClass[],
): PathClass | null {
  if (files.length === 0) return null;
  const covers = (c: PathClass): boolean =>
    files.every((file) => c.patterns.some((pattern) => matchesGlob(pattern, file)));
  return classes.find(covers) ?? null;
}

/** Facts for the review decision. `undefined` means the host could not read the fact. */
export interface ReviewInputs {
  /** Current head commit of the pull request. */
  readonly headSha: string | undefined;
  /** Head commits that already have a recorded review verdict. */
  readonly reviewedHeads: readonly string[] | undefined;
  /** Tree hash of the head commit: identifies the content, whatever the commit id. */
  readonly headTree: string | undefined;
  /**
   * Tree hashes that already have a recorded review verdict or a recorded
   * path-class skip, for the same base. Skips are keyed on the tree so that
   * a re-created commit with identical content is not paid for twice.
   */
  readonly settledTrees: readonly string[] | undefined;
  /**
   * Glob patterns of security-relevant paths (CI and gate configuration,
   * authentication code, dependency manifests and the like). A change that
   * touches one is never skipped by path class.
   */
  readonly securityPaths: readonly string[];
  /**
   * Proof that the approval of an earlier head carries to this one: the head
   * is a clean two-parent merge of the base, and the files the base changed
   * are disjoint from the pull request's files.
   */
  readonly carry:
    { readonly cleanBaseMerge: boolean; readonly filesDisjoint: boolean } | null | undefined;
  /** Paths the pull request changes. */
  readonly changedFiles: readonly string[] | undefined;
  /** Configured path classes, in order. */
  readonly pathClasses: readonly PathClass[];
  /** A trusted author explicitly asked for a review of this head. */
  readonly explicitRequest: boolean;
}

/**
 * Decides whether an AI review is needed for the current head.
 *
 * Skips, in order: a verdict is already recorded for this exact head, or for
 * this exact tree; the pull request changes no files; the approval provably
 * carries over a base merge; every changed file is in a path class that the
 * configuration explicitly marks `review: skip` and none is security-relevant.
 * There is no built-in path class: nothing is skipped by path unless an
 * operator configured it. An explicit request from a trusted author overrides
 * the path-class and carry rules, but never re-reviews settled content.
 */
export function shouldReview(inputs: ReviewInputs): AiDecision {
  const { headSha, reviewedHeads, carry, changedFiles } = inputs;
  if (headSha === undefined) return RUN;
  if (reviewedHeads?.includes(headSha) === true) return skip("review-recorded-for-head");
  if (inputs.headTree !== undefined && inputs.settledTrees?.includes(inputs.headTree) === true) {
    return skip("review-recorded-for-tree");
  }
  if (changedFiles?.length === 0) return skip("empty-diff");
  if (inputs.explicitRequest) return RUN;
  if (carry?.cleanBaseMerge === true && carry.filesDisjoint) return skip("approval-carried");
  if (changedFiles !== undefined) {
    const sensitive = changedFiles.some((file) =>
      inputs.securityPaths.some((pattern) => matchesGlob(pattern, file)),
    );
    const matched = sensitive ? null : classifyPaths(changedFiles, inputs.pathClasses);
    if (matched?.review === "skip") return skip(`path-class-${matched.name}`);
  }
  return RUN;
}

const SEVERITY_RANK: Readonly<Record<Severity, number>> = { BLOCKER: 3, MAJOR: 2, MINOR: 1 };

/** The part of a finding the fix decision needs. */
export interface OpenFinding {
  /** Stable identifier of the finding. */
  readonly id: string;
  readonly severity: Severity;
  /** True once a recorded disposition (fixed, declined, deferred or left unchanged) answers the finding. */
  readonly answered: boolean;
}

/** Why the checks are red, when the host can say so without a model. */
export type HostExplainedFailure =
  /** The same check fails on the base branch: the pull request did not break it. */
  | "base-also-failing"
  /** The check did not run or was cancelled (infrastructure, not code). */
  | "check-infrastructure"
  /** A required check has not reported yet. */
  | "check-pending";

/** Facts for the fix decision. `undefined` means the host could not read the fact. */
export interface FixInputs {
  /** Findings of the latest review of the current head. */
  readonly findings: readonly OpenFinding[] | undefined;
  /** Findings below this severity do not trigger a fix. */
  readonly minSeverity: Severity;
  /** Check failures the fixer would be asked to repair (already trimmed to failures). */
  readonly failingChecks: number | undefined;
  /** Set when the host can state the cause of the red checks without a model. */
  readonly hostExplainedFailure: HostExplainedFailure | null;
  /** Fingerprint of the context the fixer would get (head, findings, failures). */
  readonly contextFingerprint: string;
  /** Fingerprints of contexts the fixer has already been run with on this thread. */
  readonly attemptedFingerprints: readonly string[];
}

/**
 * Decides whether the AI fixer should run.
 *
 * Skips, in order: the fixer was already run with this exact context (a retry
 * with no new information buys nothing); the red checks have a cause the host
 * can state; there are no findings and no failing checks; every finding is
 * answered; every unanswered finding is below the configured severity.
 */
export function shouldFix(inputs: FixInputs): AiDecision {
  if (inputs.attemptedFingerprints.includes(inputs.contextFingerprint)) {
    return skip("no-new-information");
  }
  const { findings, failingChecks } = inputs;
  if (findings === undefined || failingChecks === undefined) return RUN;
  const checksNeedFix = failingChecks > 0 && inputs.hostExplainedFailure === null;
  if (checksNeedFix) return RUN;
  const open = findings.filter((finding) => !finding.answered);
  const actionable = open.filter(
    (finding) => SEVERITY_RANK[finding.severity] >= SEVERITY_RANK[inputs.minSeverity],
  );
  if (actionable.length > 0) return RUN;
  if (failingChecks > 0 && inputs.hostExplainedFailure !== null) {
    return skip(`checks-${inputs.hostExplainedFailure}`);
  }
  if (findings.length === 0) return skip("no-findings");
  if (open.length === 0) return skip("all-findings-answered");
  return skip("findings-below-threshold");
}

/** Facts for the conflict decision. `undefined` means the host could not read the fact. */
export interface ConflictInputs {
  /** Result of the host's own trial merge of the base into the branch. */
  readonly trialMerge: "clean" | "conflicted" | undefined;
  /** Files left conflicted by the trial merge. */
  readonly conflictedFiles: readonly string[] | undefined;
  /** Glob patterns of lockfiles, which the host regenerates and never merges as text. */
  readonly lockfilePatterns: readonly string[];
}

/**
 * Decides whether a merge conflict needs an agent.
 *
 * Skips when the host's trial merge is clean (the host commits it) and when
 * only lockfiles conflict (the host regenerates them). Anything else is a
 * real content conflict and needs judgment.
 */
export function shouldResolveWithAgent(inputs: ConflictInputs): AiDecision {
  if (inputs.trialMerge === "clean") return skip("merges-cleanly");
  const files = inputs.conflictedFiles;
  if (inputs.trialMerge === undefined || files === undefined) return RUN;
  if (files.length === 0) return skip("merges-cleanly");
  const isLockfile = (file: string): boolean =>
    inputs.lockfilePatterns.some((pattern) => matchesGlob(pattern, file));
  return files.every(isLockfile) ? skip("lockfile-only") : RUN;
}

/** A structured log event. */
export interface SkipLogEvent {
  readonly name: "ai.skipped";
  readonly fields: { readonly role: string; readonly reason: string; readonly thread: string };
}

/**
 * The log event for a skipped model call, or `null` when the call runs. Every
 * skip is logged under the stable name `ai.skipped` so savings can be counted.
 */
export function aiSkippedEvent(
  role: string,
  threadKey: string,
  decision: AiDecision,
): SkipLogEvent | null {
  if (decision.run) return null;
  return { name: "ai.skipped", fields: { role, reason: decision.reason, thread: threadKey } };
}

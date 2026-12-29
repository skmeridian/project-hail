import { isDigest, sameLabel } from "./facts.js";
import type { Read } from "./facts.js";

/** One proposed part of a plan that is too big for one pull request. */
export interface PlanPart {
  readonly lines: number;
  readonly files: number;
}

/** Whether the plan's premise is still work, partly done, or already done. */
export type Premise = "still-true" | "partly-done" | "already-done";

/**
 * Evidence for the premise. The host checks the quote at that file and line
 * of the base commit the build will use.
 */
export interface PremiseEvidence {
  readonly file: string;
  readonly line: number;
  readonly quote: string;
  /** The host found that quote at that line. */
  readonly holds: boolean;
}

/** What was known about a plan. Unknown and unreadable are both `ok: false`. */
export interface PlanFacts {
  /** The plan's premise, with evidence the host has checked. */
  readonly premise: Read<Premise>;
  readonly evidence: Read<PremiseEvidence>;
  /** The issue is unclear or contradicts itself. */
  readonly unclear: Read<boolean>;
  /**
   * The issue still needs money, art or another approval the repository's rules
   * demand. What a maintainer approved with exactly this plan does not count.
   */
  readonly needsApproval: Read<boolean>;
  /** The plan itself has a question. */
  readonly question: Read<boolean>;
  /** The plan touches a protected path. */
  readonly protectedPath: Read<boolean>;
  readonly lines: Read<number>;
  readonly files: Read<number>;
  /** The parts a split would make. Looked at only when the plan is too big. */
  readonly parts: Read<readonly PlanPart[]>;
  /**
   * Labels on the issue, for an approval that is required only for some
   * labels. Unreadable matters only then, and only when the plan fits.
   */
  readonly approvalLabels: Read<readonly string[]>;
  /** Maintainer approved this exact plan digest; unreadable is no approval. */
  readonly approval: Read<{ readonly digest: string } | null>;
  /** Digest of this plan. */
  readonly digest: Read<string>;
}

/** The repository's size and approval settings, as plain numbers and words. */
export interface PlanRules {
  readonly maxChangedLines: number;
  readonly maxFiles: number;
  /** Share of those two limits, greater than 0 and at most 1. */
  readonly maxShare: number;
  readonly maxParts: number;
  readonly whenTooBig: "split" | "ask" | "propose";
  /** Ignored when `whenTooBig` is `ask`: asking always asks. Anything else but `none` posts a comment. */
  readonly splitNotice: "comment" | "none";
  readonly approval: {
    readonly mode: "never" | "labels" | "always";
    readonly labels: readonly string[];
  };
}

/** What changed on the base since a stored plan was made. */
export interface PlanBaseFacts {
  readonly moved: Read<boolean>;
  /** Whether approval of this exact digest is recorded: null means none. */
  readonly approval: Read<{ readonly digest: string } | null>;
  readonly digest: Read<string>;
  /** Whether the evidence quoted by the plan is unchanged on the new base. */
  readonly evidenceUnchanged: Read<boolean>;
  /** Named plan files that changed on the new base. */
  readonly changedNamedFiles: Read<readonly string[]>;
  /** Replans already used for this round, and the configured cap. */
  readonly replans: number;
  readonly maxReplans: number;
}

/** Whether the stored plan may be kept after the base moves. */
export type PlanBaseRuling =
  | { readonly outcome: "keep"; readonly reason: string }
  | { readonly outcome: "plan again"; readonly reason: string };

/** Keep unchanged plans and bound replanning when a moved base invalidates one. */
export function judgePlanOnBaseMove(facts: PlanBaseFacts): PlanBaseRuling {
  if (!facts.moved.ok)
    return {
      outcome: "plan again",
      reason: "Whether the base moved could not be read, so the plan is made again.",
    };
  if (!facts.moved.value)
    return { outcome: "keep", reason: "The base did not move, so the plan is kept." };
  const approvalMatches =
    facts.approval.ok &&
    facts.digest.ok &&
    facts.approval.value !== null &&
    isDigest(facts.approval.value.digest) &&
    isDigest(facts.digest.value) &&
    facts.approval.value.digest === facts.digest.value;
  const evidenceChanged = !facts.evidenceUnchanged.ok || !facts.evidenceUnchanged.value;
  const filesChanged = !facts.changedNamedFiles.ok || facts.changedNamedFiles.value.length > 0;
  if (!evidenceChanged && !filesChanged)
    return {
      outcome: "keep",
      reason:
        "The base moved, but the plan evidence and every named file are unchanged, so the plan is kept.",
    };
  if (
    !Number.isSafeInteger(facts.replans) ||
    facts.replans < 0 ||
    !Number.isSafeInteger(facts.maxReplans) ||
    facts.maxReplans < 0 ||
    facts.maxReplans > 10
  )
    return {
      outcome: "plan again",
      reason: "The replan limit could not be read, so the plan is made again.",
    };
  if (facts.replans >= facts.maxReplans)
    return {
      outcome: "keep",
      reason:
        "The replan limit is reached, so the build runs on the base the last plan was made for and the check before push handles the move.",
    };
  if (filesChanged) {
    return {
      outcome: "plan again",
      reason: `The base moved and a named plan file changed (${facts.changedNamedFiles.ok ? facts.changedNamedFiles.value.join(", ") : "unreadable"}), so the plan is made again${approvalMatches ? " and needs fresh approval" : ""}.`,
    };
  }
  return {
    outcome: "plan again",
    reason: `The base moved and the plan evidence ${facts.evidenceUnchanged.ok ? "changed" : "could not be checked"}, so the plan is made again${approvalMatches ? " and needs fresh approval" : ""}.`,
  };
}

/** What the host does with the plan. A part that is too big is a question, never another split. */
export type PlanRuling =
  | { readonly outcome: "build"; readonly reason: string }
  | { readonly outcome: "wait for approval"; readonly reason: string }
  | { readonly outcome: "split"; readonly notice: "comment" | "none"; readonly reason: string }
  | { readonly outcome: "ask before the split"; readonly reason: string }
  | { readonly outcome: "propose only"; readonly reason: string }
  | { readonly outcome: "question"; readonly reason: string }
  | { readonly outcome: "protected"; readonly reason: string }
  | { readonly outcome: "already done"; readonly reason: string };

const SCAN = 1000;

const question = (reason: string): PlanRuling => ({ outcome: "question", reason });

/** The quote is one clean line the host could have checked. */
function evidenceHolds(evidence: PremiseEvidence): boolean {
  const { file, line, quote, holds } = evidence;
  if (holds !== true) return false;
  if (file === "" || file !== file.trim() || /[\r\n]/u.test(file)) return false;
  if (file.startsWith("/") || /^[A-Za-z]:/u.test(file)) return false;
  const parts = file.split(/[/\\]/u);
  if (parts.some((part) => part === "" || part === "." || part === "..")) return false;
  if (!Number.isSafeInteger(line) || line < 1) return false;
  if (quote === "" || quote !== quote.trim() || /[\r\n]/u.test(quote) || quote.length > 400) {
    return false;
  }
  return true;
}

/**
 * Already done, with evidence that holds, finishes in one comment. Evidence
 * that does not hold is a question. A premise that is still true, or only
 * partly done, is not decided here.
 */
function premiseRuling(facts: PlanFacts): PlanRuling | null {
  if (!facts.premise.ok) return question("The premise could not be read.");
  const premise = facts.premise.value;
  if (premise === "still-true") return null;
  if (!facts.evidence.ok) return question("The evidence could not be read.");
  if (!evidenceHolds(facts.evidence.value)) return question("The evidence does not hold.");
  if (premise === "already-done") {
    return {
      outcome: "already done",
      reason:
        "The work is already done and the evidence holds, so one comment says so and nothing is built. A person closes the issue.",
    };
  }
  return null;
}

const whole = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

const usableLimit = (value: number): boolean => Number.isSafeInteger(value) && value >= 1;

const usableShare = (value: number): boolean => Number.isFinite(value) && value > 0 && value <= 1;

const usableParts = (value: number): boolean =>
  Number.isSafeInteger(value) && value >= 2 && value <= 100;

/** The share, taken to three decimal places, of one pull request limit. */
function allowance(limit: number, share: number): number {
  const thousandths = Math.round(share * 1000);
  return Math.floor((limit * thousandths) / 1000);
}

export function planFits(lines: number, files: number, rules: PlanRules): boolean {
  return (
    lines <= allowance(rules.maxChangedLines, rules.maxShare) &&
    files <= allowance(rules.maxFiles, rules.maxShare)
  );
}

/** A part that does not fit, or null when the parts do not change the outcome. */
function problemInParts(facts: PlanFacts, rules: PlanRules): string | null {
  if (!facts.parts.ok) {
    return rules.whenTooBig === "ask" ? null : "The estimate could not be read.";
  }
  const scanned = Math.min(facts.parts.value.length, SCAN);
  for (let index = 0; index < scanned; index += 1) {
    const part = facts.parts.value[index];
    if (
      part === undefined ||
      !whole(part.lines) ||
      !whole(part.files) ||
      !planFits(part.lines, part.files, rules)
    ) {
      return "A part does not fit in one pull request, so this is a question and it is not split again.";
    }
  }
  return null;
}

function mustApprove(facts: PlanFacts, rules: PlanRules): boolean {
  const { mode, labels } = rules.approval;
  if (mode === "always") return true;
  if (mode !== "labels") return false;
  if (labels.length < 1 || !facts.approvalLabels.ok) return true;
  return facts.approvalLabels.value.some((name) =>
    labels.some((wanted) => sameLabel(name, wanted)),
  );
}

const FITS = "The plan fits in one pull request.";
const WAIT = "The plan fits, and a person must approve it first.";

function approvalOrBuild(facts: PlanFacts, rules: PlanRules): PlanRuling {
  const { mode } = rules.approval;
  if (mode !== "never" && mode !== "labels" && mode !== "always") {
    return question("The size limit is not usable.");
  }
  if (approvedPlan(facts))
    return { outcome: "build", reason: "The approved plan is stored and built as it is." };
  if (mustApprove(facts, rules)) return { outcome: "wait for approval", reason: WAIT };
  return { outcome: "build", reason: FITS };
}

function approvedPlan(facts: PlanFacts): boolean {
  return (
    facts.approval.ok &&
    facts.approval.value !== null &&
    facts.digest.ok &&
    isDigest(facts.approval.value.digest) &&
    isDigest(facts.digest.value) &&
    facts.approval.value.digest === facts.digest.value
  );
}

function tooBig(facts: PlanFacts, rules: PlanRules): PlanRuling {
  const mode = rules.whenTooBig;
  const known = mode === "split" || mode === "ask" || mode === "propose";
  if (mode === "split" && !usableParts(rules.maxParts)) {
    return question("The size limit is not usable.");
  }
  const problem = problemInParts(facts, rules);
  if (problem !== null) return question(problem);
  if (!known) return question("The size limit is not usable.");
  if (mode === "ask" && !approvedPlan(facts)) {
    return {
      outcome: "ask before the split",
      reason: "It is larger than one pull request, so a person is asked before it is split.",
    };
  }
  if (mode === "propose" && !approvedPlan(facts)) {
    return {
      outcome: "propose only",
      reason: "It is larger than one pull request, so the parts are only proposed.",
    };
  }
  const count = facts.parts.ok ? facts.parts.value.length : 0;
  if (count < 2) return question("A split needs at least two parts that each fit.");
  if (count > rules.maxParts) {
    return question(`A split may have at most ${String(rules.maxParts)} parts.`);
  }
  const notice = rules.splitNotice === "none" ? "none" : "comment";
  const posted = notice === "none" ? "no comment is posted" : "a comment is posted";
  return {
    outcome: "split",
    notice,
    reason: `It is larger than one pull request, so it is split into ${String(count)} parts, and ${posted}.`,
  };
}

/**
 * What to do with one plan. The premise comes first: already done, with
 * evidence that holds, is one comment and no build. A question comes before
 * a protected path, and both come before the size. Approval holds only a
 * plan that fits. A part that is itself too large is a question, never
 * another split. Nothing calls this yet.
 */
export function judgePlan(facts: PlanFacts, rules: PlanRules): PlanRuling {
  const premise = premiseRuling(facts);
  if (premise !== null) return premise;
  if (!facts.unclear.ok) return question("Whether the issue is clear could not be read.");
  if (facts.unclear.value) return question("The issue is unclear or contradicts itself.");
  if (!facts.needsApproval.ok)
    return question("Whether the issue needs an approval could not be read.");
  if (facts.needsApproval.value) return question("The issue needs money, art or another approval.");
  if (!facts.question.ok) return question("Whether the plan has a question could not be read.");
  if (facts.question.value) return question("The plan has a question.");
  if (!facts.protectedPath.ok) {
    return { outcome: "protected", reason: "Protected paths could not be read." };
  }
  if (facts.protectedPath.value)
    return { outcome: "protected", reason: "It touches a protected path." };
  if (
    !usableLimit(rules.maxChangedLines) ||
    !usableLimit(rules.maxFiles) ||
    !usableShare(rules.maxShare)
  ) {
    return question("The size limit is not usable.");
  }
  if (
    !facts.lines.ok ||
    !facts.files.ok ||
    !whole(facts.lines.value) ||
    !whole(facts.files.value)
  ) {
    return question("The estimate could not be read.");
  }
  if (planFits(facts.lines.value, facts.files.value, rules)) return approvalOrBuild(facts, rules);
  return tooBig(facts, rules);
}

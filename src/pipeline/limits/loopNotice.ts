import type { ConflictFile } from "../handlers/deps.js";
import { quotedPath } from "./conflictTries.js";
import type { BoundAction, LimitId, LoopNotice, LoopStep } from "./loopTypes.js";
import type { Progress } from "./progress.js";
import type { SizeFinding } from "./sizeTypes.js";

/** A limit that was reached and that no grant covers. */
export interface Halt {
  readonly limit: LimitId;
  readonly action: BoundAction;
  readonly actual: number;
  /** The limit in force, grants already used included. */
  readonly max: number;
  /** True when the value is one the hard ceiling does not allow: no extension can cover it. */
  readonly atCeiling: boolean;
  /** The round that was asked for, when a loop bound halted it. */
  readonly step?: LoopStep;
  readonly progress?: Extract<Progress, { kind: "no-progress" }>;
  readonly finding?: SizeFinding;
  /** The conflicting files that were tried too often, the worst first. */
  readonly files?: readonly ConflictFile[];
  /** The limit is not passed, but nothing is left under it for a fix. */
  readonly noRoom?: true;
  /** The fix was made and is over the limit, so it was not pushed. */
  readonly refusedPush?: true;
  /**
   * Set when the change could not be measured file by file. `total`: the
   * figure is the code host's own total. Otherwise there is no figure, for
   * the reason named, and no later attempt would find one.
   */
  readonly unmeasured?: "total" | "file-list-truncated" | "sources-disagree";
}

/** Most limits named in one warning. The rest are counted. */
const MAX_WARNED = 5;

/** The text of the one warning a commit gets, about every size limit that only warns; undefined when none does. */
export function warningText(findings: readonly SizeFinding[]): string | undefined {
  if (findings.length === 0) return undefined;
  const lines = findings.slice(0, MAX_WARNED).map(({ actual, max, limit, path }) => {
    const where = path === undefined ? "" : ` in ${quotedPath(path)}`;
    return `${actual} against a limit of ${max} (limits.${limit})${where}`;
  });
  const more = findings.length - lines.length;
  return `${lines.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

const NOT_CONVERGING: Readonly<Record<string, string>> = {
  oscillation: "a fix brought back something an earlier fix had removed",
  "repeated-finding":
    "the same finding came back after every fix round, whether the fixer fixed, declined, deferred, left it unchanged or skipped it",
  "reviewer-flip-flop": "the reviewer keeps raising a different finding on the same lines",
  "only-minor-findings":
    "the reviewer keeps asking for changes without a finding severe enough to block",
  "findings-not-decreasing": "the number of findings has stopped going down",
};

/** A size limit is judged anew at every head, so a smaller change passes it. */
const SPLIT = "Split the change into smaller pull requests and push the smaller change.";

/** A count per head starts again at a new one. */
const PUSH_NEW_HEAD = "Push a commit: a new head has its own count for this limit.";

/** Holds back only the fixer: a commit that a person pushes is still reviewed. */
const FIXES = "fix.max_rounds_per_pr";

/** What the figure of a refused push counts. */
function refusedFigure(limit: LimitId): string {
  if (limit === "fix.max_growth") {
    return "The lines of all fixes on this pull request together, this one included";
  }
  if (limit === "pr.max_changed_lines") return "The lines of the whole pull request with this fix";
  if (limit === "pr.max_files") return "The files of the whole pull request with this fix";
  if (limit === "file.max_lines") return "The length of a file with this fix";
  return "The lines this fix changes";
}

const inFile = ({ finding }: Halt): string =>
  finding?.path === undefined ? "" : ` in ${quotedPath(finding.path)}`;

function describe(halt: Halt): Pick<LoopNotice, "what" | "why"> & { readonly first: string[] } {
  const figures = `${halt.actual} against a limit of ${halt.max} (limits.${halt.limit})`;
  if (halt.progress?.reason === "claims-untestable") {
    return {
      what: "The fixes cannot be tested, so no further round was started.",
      why: `This repository has no check commands configured (checks.commands), so no claimed fix was ever confirmed, and the same finding came back ${halt.progress.times} times.`,
      first: ["Configure checks.commands for this repository, with a command that runs its tests."],
    };
  }
  if (halt.progress !== undefined) {
    return {
      what: "The loop is not converging, so no further round was started.",
      why: `${NOT_CONVERGING[halt.progress.reason] ?? "no progress"} (${halt.progress.reason}).`,
      first: ["Read the open findings and resolve or dismiss them by hand."],
    };
  }
  if (halt.unmeasured === "file-list-truncated" || halt.unmeasured === "sources-disagree") {
    const truncated = halt.unmeasured === "file-list-truncated";
    const cause = truncated
      ? "The code host lists only part of the files this pull request changes"
      : "The code host lists changed files that the branch itself does not show as changed";
    return {
      what: "The size of the change cannot be checked, so no round was started.",
      why: `${cause}, and an unmeasured change is never taken for a small one.`,
      first: [
        truncated
          ? SPLIT
          : "Merge the base branch into this branch and push, so that both sides agree again.",
      ],
    };
  }
  if (halt.unmeasured === "total") {
    return {
      what: "The change is too large to be measured file by file, so no round was started.",
      why: `The code host's own total is ${halt.actual} against a hard ceiling of ${halt.max} (limits.${halt.limit}). Nothing is left out of that total, lockfiles and generated files included.`,
      first: [SPLIT],
    };
  }
  const floorOnly =
    halt.finding?.beforeUnknown === true
      ? " The size of the pull request before the first fix is not known, so only the floor of this limit is allowed."
      : "";
  if (halt.refusedPush === true) {
    return {
      what: "The fix is over a size limit, so it was not pushed.",
      why: `${refusedFigure(halt.limit)}: ${figures}${inFile(halt)}.${floorOnly}`,
      first: [
        "Fix the open findings by hand and push, or split the change into smaller pull requests.",
      ],
    };
  }
  if (halt.noRoom === true) {
    return {
      what: "A fix would take the change over a size limit, so none was started.",
      why: `${figures}, which leaves no room for another line.${floorOnly}`,
      first: [
        "Fix the open findings by hand and push, or split the change into smaller pull requests.",
      ],
    };
  }
  if (halt.finding !== undefined) {
    return {
      what: "The change is over a size limit. A fixer cannot make a change smaller, so none was started.",
      why: `${figures}${inFile(halt)}.`,
      first: [SPLIT, "If the lines are generated, add their path to limits.excluded_paths."],
    };
  }
  if (halt.limit === "max_elapsed") {
    return {
      what: "The loop has worked on this pull request longer than its time limit.",
      why: Number.isFinite(halt.actual)
        ? `${Math.floor(halt.actual / 60_000)} working minutes against a limit of ${Math.floor(halt.max / 60_000)} (limits.max_elapsed). Only time in which a job was running is counted, over the whole life of the pull request. A new commit, closing and reopening it, or a new opt-in does not start it anew.`
        : "The time the loop started could not be read, which counts as the limit reached (limits.max_elapsed).",
      first: ["Check why so much work was needed: repeated rounds, or runs that take very long."],
    };
  }
  const perHead = halt.limit.endsWith("per_head");
  if (halt.limit.startsWith("external.max_unanswered_")) {
    const where = perHead ? "at this commit" : "too often on this pull request";
    return {
      what: `The external reviewers were asked and gave no verdict ${where}, so nobody was asked again.`,
      why: `${figures}. A refusal, silence and a reviewer that has used up its own allowance all count.`,
      first: [
        "Check that the external reviewer works for this repository and has allowance left.",
        ...(perHead ? [PUSH_NEW_HEAD] : []),
      ],
    };
  }
  const [file] = halt.files ?? [];
  if (file !== undefined) {
    const more = (halt.files ?? []).length - 1;
    const others =
      more > 0 ? ` The same holds for ${more} more conflicting file${more === 1 ? "" : "s"}.` : "";
    const other = file.otherPr;
    return {
      what: `The conflict in ${quotedPath(file.path)} came back or was not resolved, so no model was started again.`,
      why: `${figures} for this file.${other === undefined ? "" : ` The other side comes from pull request ${other}.`}${others} Only a resolution that reached the code host clears the count.`,
      first: [
        "Resolve the conflict by hand and push.",
        other === undefined
          ? "Merge the pull requests that change this file one after the other, not side by side."
          : `Merge the pull requests that change this file one after the other, not side by side: this one and pull request ${other} touch the same lines.`,
      ],
    };
  }
  if (halt.step === "update") {
    return {
      what: "The branch was updated from its base branch again and again, so nothing more was started.",
      why: `${figures}. Conflict resolutions count, and updates that led to a new review. Either the base branch moves faster than the reviews here, or the same files keep conflicting. New commits do not reset this count.`,
      first: [
        "Check whether another open pull request keeps changing the same files, and merge one of them first.",
        "Update the branch by hand when the base branch is quiet, and push.",
      ],
    };
  }
  if (halt.step === "fix" && !halt.limit.startsWith("fix.")) {
    return {
      what: "No review round is left to check another fix, so no fix was started.",
      why: `${figures}. New commits do not reset this count.`,
      first: ["Finish the change by hand, or close this pull request and open a smaller one."],
    };
  }
  return {
    what: `The loop reached its round limit ${perHead ? "at this commit" : "for this pull request"}.`,
    why: perHead ? `${figures}.` : `${figures}. New commits do not reset this count.`,
    first: [
      perHead
        ? PUSH_NEW_HEAD
        : halt.limit === FIXES
          ? "Fix the open findings by hand and push: the new commit is reviewed as long as a review round is left."
          : "Finish the change by hand, or close this pull request and open a smaller one.",
    ],
  };
}

/** What one extension buys, for the limits that a new commit does not reset; null for the others. */
function buys({ limit, step }: Halt): string | null {
  if (limit === "max_elapsed") return "the configured time once more";
  if (limit === "no_progress") return "one more round";
  if (limit === "external.max_unanswered_per_pr") return "one more request";
  if (limit === "update.max_rounds_per_pr") return "one more update";
  if (limit === "update.max_attempts_per_file") return "one more attempt";
  if (!limit.endsWith(".max_rounds_per_pr")) return null;
  return step === "fix" ? "one more fix and its review" : "one more round";
}

/**
 * What lifts the limit besides the steps named before. Where the count goes
 * on with the pull request it says that a new commit does not help: people
 * push one first and wonder why nothing happens. Two such limits are
 * different: a person can do by hand what the loop no longer does, an update
 * or a fix, and their push goes on from there.
 */
function resume(halt: Halt, extendCommand: string): string {
  const bought = buys(halt);
  const byHand = halt.limit.startsWith("update.") || halt.limit === FIXES;
  if (halt.atCeiling) {
    const none =
      bought === null || byHand
        ? ""
        : " Nothing resumes the loop on this pull request: a person finishes it, or opens a new one.";
    return `This limit is at its hard ceiling and cannot be extended.${none}`;
  }
  if (bought === null) {
    return `A maintainer can comment ${extendCommand} to extend this limit once for this pull request.`;
  }
  const command = `a maintainer comments ${extendCommand}, which allows ${bought}.`;
  return byHand ? `Or ${command}` : `To resume, ${command} A new commit does not resume it.`;
}

/**
 * Builds the one notice for a reached limit: what stopped, why, and what a
 * human can do. The text is host-authored; a file path appears only quoted,
 * and the caller still passes every field through the outbound guard.
 *
 * Invariants: `reason` is a notice reason code (lowercase words joined by
 * hyphens), which `buildNotice` requires; `actions` is never empty, and an extension is offered only
 * when the limit is below its hard ceiling. The actions name what lifts the limit (the command, a push
 * or both) or say that nothing does, and never name a step that would not lift it as one that does.
 */
export function noticeFor(halt: Halt, extendCommand: string): LoopNotice {
  const { what, why, first } = describe(halt);
  if (halt.unmeasured !== undefined && halt.unmeasured !== "total") {
    const actions = [...first, "No command can skip this check."];
    return { reason: "size-unmeasurable", what, why, actions, atCeiling: true };
  }
  const reason =
    halt.progress === undefined
      ? `limit-${halt.limit.replace(/[._]/gu, "-")}`
      : halt.progress.reason === "claims-untestable"
        ? "checks-not-configured"
        : `no-progress-${halt.progress.reason}`;
  const actions = [...first, resume(halt, extendCommand)];
  return { reason, what, why, actions, ...(halt.atCeiling ? { atCeiling: true } : {}) };
}

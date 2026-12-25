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
  /** The limit is not passed, but nothing is left under it for a fix. */
  readonly noRoom?: true;
  /**
   * Set when the change could not be measured file by file. `total`: the
   * figure is the code host's own total. Otherwise there is no figure, for
   * the reason named, and no later attempt would find one.
   */
  readonly unmeasured?: "total" | "file-list-truncated" | "sources-disagree";
}

/** Longest part of a file path quoted in a notice, so a path cannot push the advice out of the capped text. */
const MAX_PATH_CHARS = 200;

/** Most limits named in one warning. The rest are counted. */
const MAX_WARNED = 5;

/** A path as a notice quotes it: capped, and escaped, because a file name is untrusted. */
const quoted = (path: string): string => JSON.stringify(path.slice(0, MAX_PATH_CHARS));

/** The text of the one warning a commit gets, about every size limit that only warns; undefined when none does. */
export function warningText(findings: readonly SizeFinding[]): string | undefined {
  if (findings.length === 0) return undefined;
  const lines = findings.slice(0, MAX_WARNED).map(({ actual, max, limit, path }) => {
    const where = path === undefined ? "" : ` in ${quoted(path)}`;
    return `${actual} against a limit of ${max} (limits.${limit})${where}`;
  });
  const more = findings.length - lines.length;
  return `${lines.join("; ")}${more > 0 ? `; and ${more} more` : ""}.`;
}

const NOT_CONVERGING: Readonly<Record<string, string>> = {
  oscillation: "a fix brought back something an earlier fix had removed",
  "repeated-finding": "the same finding came back after the fixer reported it as fixed or declined",
  "reviewer-flip-flop": "the reviewer keeps raising a different finding on the same lines",
  "only-minor-findings":
    "the reviewer keeps asking for changes without a finding severe enough to block",
  "findings-not-decreasing": "the number of findings has stopped going down",
};

function describe(halt: Halt): Pick<LoopNotice, "what" | "why"> & { readonly first: string[] } {
  const figures = `${halt.actual} against a limit of ${halt.max} (limits.${halt.limit})`;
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
          ? "Split the change into smaller pull requests."
          : "Merge the base branch into this branch and push, so that both sides agree again.",
      ],
    };
  }
  if (halt.unmeasured === "total") {
    return {
      what: "The change is too large to be measured file by file, so no round was started.",
      why: `The code host's own total is ${halt.actual} against a hard ceiling of ${halt.max} (limits.${halt.limit}). Nothing is left out of that total, lockfiles and generated files included.`,
      first: ["Split the change into smaller pull requests."],
    };
  }
  if (halt.noRoom === true) {
    return {
      what: "A fix would take the change over a size limit, so none was started.",
      why: `${figures}, which leaves no room for another line.`,
      first: ["Fix the open findings by hand, or split the change into smaller pull requests."],
    };
  }
  if (halt.finding !== undefined) {
    const where = halt.finding.path === undefined ? "" : ` in ${quoted(halt.finding.path)}`;
    return {
      what: "The change is over a size limit. A fixer cannot make a change smaller, so none was started.",
      why: `${figures}${where}.`,
      first: [
        "Split the change into smaller pull requests.",
        "If the lines are generated, add their path to limits.excluded_paths.",
      ],
    };
  }
  if (halt.limit === "max_elapsed") {
    return {
      what: "The loop has worked longer than its time limit.",
      why: Number.isFinite(halt.actual)
        ? `${Math.floor(halt.actual / 60_000)} working minutes against a limit of ${Math.floor(halt.max / 60_000)} (limits.max_elapsed). Only time in which a job was running is counted.`
        : "The time the loop started could not be read, which counts as the limit reached (limits.max_elapsed).",
      first: ["Check why so much work was needed: repeated rounds, or runs that take very long."],
    };
  }
  const perHead = halt.limit.endsWith("per_head");
  if (halt.limit === "external.max_unanswered_per_head") {
    return {
      what: "The external reviewers were asked and gave no verdict at this commit, so nobody was asked again.",
      why: `${figures}. A refusal, silence and a reviewer that has used up its own allowance all count.`,
      first: ["Check that the external reviewer works for this repository and has allowance left."],
    };
  }
  if (halt.step === "update") {
    return {
      what: "The branch was updated from its base branch again and again, so nothing more was started.",
      why:
        halt.limit === "update.max_rounds_per_base"
          ? `${figures}. These are conflict resolutions against the same commit of the base branch.`
          : `${figures}. Conflict resolutions count, and updates that led to a new review.`,
      first: [
        "Check whether another open pull request keeps changing the same files, and merge one of them first.",
        "Update the branch by hand when the base branch is quiet.",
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
        ? "Push a commit: a new head has its own count for this limit."
        : "Finish the change by hand, or close this pull request and open a smaller one.",
    ],
  };
}

/**
 * Builds the one notice for a reached limit: what stopped, why, and what a
 * human can do. The text is host-authored; a file path appears only quoted,
 * and the caller still passes every field through the outbound guard.
 *
 * Invariants: `reason` is a notice reason code (lowercase words joined by
 * hyphens), which `buildNotice` requires; `actions` is never empty, and an extension is offered only
 * when the limit is below its hard ceiling.
 */
export function noticeFor(halt: Halt, extendCommand: string): LoopNotice {
  const { what, why, first } = describe(halt);
  if (halt.unmeasured !== undefined && halt.unmeasured !== "total") {
    const actions = [...first, "No command can skip this check."];
    return { reason: "size-unmeasurable", what, why, actions };
  }
  const extend = halt.atCeiling
    ? "This limit is at its hard ceiling and cannot be extended."
    : `A maintainer can comment ${extendCommand} to extend this limit once for this pull request.`;
  const reason =
    halt.progress === undefined
      ? `limit-${halt.limit.replace(/[._]/gu, "-")}`
      : `no-progress-${halt.progress.reason}`;
  return { reason, what, why, actions: [...first, extend] };
}

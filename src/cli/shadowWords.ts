/**
 * Decisions of shadow mode in plain sentences, for somebody who has read none
 * of the documents. The codes stay beside them, for a search.
 */
import type { ShadowOutcome, ShadowReason } from "../core/shadowDecisions.js";
import type { Due } from "../core/shadowDecisionList.js";
import { visible } from "./untrustedText.js";

/** A merge condition as something that has to become true, and as what is wrong when it is not. */
interface Condition {
  readonly holds: string;
  readonly broken: string;
}

/** Every condition a decision can name. One place, so that it can move to a table all commands share. */
export const CONDITIONS: Readonly<Record<string, Condition>> = {
  "approval-at-head": {
    ...{ holds: "enough people approve this commit", broken: "This commit lacks an approval." },
  },
  "base-branch": {
    holds: "it points at a branch Hail merges into",
    broken: "Hail does not merge into its base branch.",
  },
  budget: {
    ...{ holds: "the budget is not used up", broken: "The budget for this work is used up." },
  },
  "checks-green": {
    ...{ holds: "the checks of the commit pass", broken: "The checks of the commit do not pass." },
  },
  consent: {
    ...{ holds: "the pull request is opted in", broken: "The pull request is not opted in." },
  },
  "external-review": {
    holds: "the external review approves the commit",
    broken: "The external review does not approve the commit.",
  },
  hold: { holds: "nobody holds it back", broken: "Somebody put it on hold." },
  "host-rules": {
    holds: "the rules of the code host for this branch are met",
    broken: "A rule of the code host for this branch is not met.",
  },
  "human-review": {
    holds: "nobody asks for changes in a review",
    broken: "A person asks for changes in a review.",
  },
  "kill-switch": {
    holds: "whoever runs Hail allows merging",
    broken: "Whoever runs Hail has stopped all merging.",
  },
  "lost-base-changes": {
    holds: "no merge of the base left out a change of the base",
    broken:
      "A merge of the base branch left out a change of the base, or that merge could not be compared.",
  },
  "merge-mode": {
    holds: "a person merges it, because Hail is set not to do that",
    broken: "Hail is set not to merge.",
  },
  mergeable: {
    holds: "the branch fits its base branch: up to date and without a conflict",
    broken: "The branch does not fit its base branch.",
  },
  open: {
    holds: "the pull request is open and no draft",
    broken: "The pull request is a draft or not open.",
  },
  "pending-instruction": {
    holds: "no instruction of a person is waiting",
    broken: "An instruction of a person is still waiting.",
  },
  "review-policy": {
    holds: "the review by Hail finds nothing that must be fixed",
    broken: "The review by Hail found something that must be fixed.",
  },
  "secrets-clean": {
    holds: "the search for secrets finds nothing",
    broken: "The search for secrets found something or did not finish.",
  },
  "threads-resolved": {
    holds: "no review thread is open",
    broken: "Review threads are still open.",
  },
  "trusted-author": {
    holds: "the author is on the list of people Hail works for",
    broken: "The author is not on the list of people Hail works for.",
  },
  "vulns-within-policy": {
    holds: "the search for known security problems finds nothing that counts",
    broken: "The search for known security problems found something or did not finish.",
  },
  window: {
    ...{ holds: "it is a time at which merging is allowed", broken: "Merging is closed now." },
  },
  facts: {
    holds: "every fact about the pull request can be read",
    broken: "A fact about the pull request could not be read.",
  },
  "shadow-commit": {
    holds: "the stored fix is on record",
    broken: "The stored fix is not on record.",
  },
};

/** Why a condition is open or not met, where the reason says more than the condition. */
const WHY: Readonly<Record<string, string>> = {
  "not-available-for-an-unpushed-commit": "cannot be known, because the fix was not pushed",
  "not-run-for-an-unpushed-commit-yet": "nothing here looks at this for a stored fix",
  "vulnerability-check-failed": "the search was tried and did not finish",
  "push-permission-unknown":
    "cannot be known: nothing shows that Hail's credential may write, so it cannot tell whether a rule restricts who may push to the branch",
  "checks-pending": "they are still running",
  "checks-missing": "a required check never reported",
  "checks-workflow-outdated":
    "the branch holds another version of a required check's workflow file than the branch Hail compares it with, and only the base branch changed it: merge the base into the branch and push",
  "checks-workflow-changed":
    "the branch holds another version of a required check's workflow file than the branch Hail compares it with, because the pull request changes that file: a person has to look at it",
  "checks-workflow-differs":
    "the branch holds another version of a required check's workflow file than the branch Hail compares it with",
  "checks-not-reported": "a required check has not reported yet",
  "external-pending": "the reviewer has not answered yet",
  "approvals-missing": "an approval is missing",
  "behind-base": "it lacks commits of its base branch",
  "mergeability-unknown": "the code host is still computing that",
  manual: "merging is left to people",
  "dry-run": "merging is a dry run",
  "unchecked-on-this-forge": "Hail cannot read them on this code host, which checks them itself",
};

/** The code or codes of a reason, as `hail decisions` prints them. */
function codes({ condition, reason }: ShadowReason): string {
  const plain = condition === reason || condition === "stop" ? reason : `${condition}: ${reason}`;
  return `[${visible(plain)}]`;
}

/** Which branch the pull request points at, and what it is stacked on. Pure. */
function baseWords({ branch, stackedOn }: NonNullable<ShadowReason["base"]>): string {
  const now = `its base is now ${visible(branch)}`;
  return stackedOn === null
    ? `${now}, which is no branch of an open pull request`
    : `${now}, the branch of pull request #${String(stackedOn)}, which has to be merged first`;
}

/** One open condition: what has to become true, and why it is open. Pure. */
export function openLine(open: ShadowReason): string {
  const holds = CONDITIONS[open.condition]?.holds ?? "one more condition of this repository holds";
  const known = open.missing === undefined ? WHY[open.reason] : visible(open.missing);
  const why = [
    ...(known === undefined ? [] : [known.replace(/\.$/u, "")]),
    ...(open.base === undefined ? [] : [baseWords(open.base)]),
    ...(open.names === undefined || open.names.length === 0
      ? []
      : [`Hail would ask ${open.names.map(visible).join(", ")}`]),
  ].join("; ");
  return `- ${holds}${why === "" ? "" : ` (${why})`} ${codes(open)}`;
}

/** One reason against a merge, or one that left it undecided. Pure. */
export function againstLine(against: ShadowReason): string {
  const known = CONDITIONS[against.condition]?.broken;
  const sentence = known ?? "Hail stopped before it could merge.";
  const base = against.base === undefined ? "" : ` (${baseWords(against.base)})`;
  const why = WHY[against.reason];
  const more = why === undefined ? "" : ` ${why.charAt(0).toUpperCase()}${why.slice(1)}.`;
  return `- ${sentence}${base}${more} ${codes(against)}`;
}

/** What a decision means, as the first words a person reads. The code of the outcome follows. */
export const OUTCOME_SENTENCE: Readonly<Record<ShadowOutcome, string>> = {
  "would-merge": "Hail would merge this commit now.",
  "would-merge-if": "Hail would merge this once these are true (it is not a yes yet):",
  "would-not-merge": "Hail would not merge this:",
  undecided: "Hail could not decide about this:",
};

const JOBS: Readonly<Record<string, string>> = {
  "run.internal-review": "the review",
  "run.fixer": "the fix",
  "run.external-review": "the external review",
  "run.external-agent": "the external review by an agent",
  "run.merge": "the look at the merge conditions",
  "run.scan": "the security scan",
  "run.update-branch": "the update of the branch",
  "run.resolve-conflict": "the work on a conflict",
  "run.notice": "a notice",
};

const RETRY = "comment `bot:retry` on the pull request (or the command you set in its place)";

/** Why a commit has no decision, and what to do. One line. Pure. */
export function dueSentence(due: Due, time: (at: Date) => string): string {
  switch (due.kind) {
    case "job":
      return `Hail is still at work on it; next is ${JOBS[due.job] ?? "another step"}, due ${time(due.at)}. Look again later. If nothing moves, see whether Hail is running.`;
    case "running": {
      const job = JOBS[due.job] ?? "a step";
      return due.silent
        ? `Hail took up ${job} at ${time(due.since)}, and the worker has given no sign of life since ${time(due.lastSign)}. Another worker takes it over when its lease has ended (\`jobs.lease\`, 5 minutes unless configured). If nothing moves, see whether Hail is running.`
        : `Hail is at work on it now: ${job}, since ${time(due.since)}. Look again later.`;
    }
    case "wait": {
      const until = due.until === null ? "" : `, at the latest until ${time(due.until)}`;
      return `Hail waits for something [${visible(due.reason)}]${until}, and goes on by itself after that. Look again later.`;
    }
    case "overdue":
      return `Hail waited for something [${visible(due.reason)}]. That wait is over${due.until === null ? "" : ` since ${time(due.until)}`}, and Hail has not gone on. See whether Hail is running; if it is, ${RETRY}.`;
    case "ended":
      if (due.reason === "no-consent" && due.detail === "foreign-commit") {
        return "The pull request is by a listed bot or by Hail, and a commit of another account, or of none that the code host knows, is on it, or a change of the branch is not one the opt-in allows, so the opt-in does not count while that stands. Take that commit out, let the bot open a new pull request from a new branch when somebody else pushed to its branch, or go on without Hail.";
      }
      return due.reason === "no-consent"
        ? "The pull request is not opted in, so Hail left it alone. Give it the opt-in label again and Hail goes on."
        : `The pull request was closed or merged before Hail had decided [${visible(due.reason)}]. Nothing more will come.`;
    case "nothing":
      return `Hail has stopped and nothing is due. Look for errors in its log, then ${RETRY}.`;
  }
}

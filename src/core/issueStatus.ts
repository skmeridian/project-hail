/** How one issue stands that Hail plans and builds. Pure: from stored facts to an answer for a person. */
import type { BuildItemState } from "./buildItems.js";
import { agentLooksSilent, doingOf, jobLooksStuck } from "./status.js";
import type { StatusFacts } from "./status.js";
import { explainReason, safeCode } from "./statusReasons.js";
import type { WhoActs } from "./statusReasons.js";

/** In the order in which a person should look at them. */
export const ISSUE_STATUS_STATES = [
  "needs-answer",
  "needs-approval",
  "stuck",
  "stopped",
  "working",
  "queued",
  "waiting",
  "split",
  "pull-request-open",
  "done",
] as const;

export type IssueStatusState = (typeof ISSUE_STATUS_STATES)[number];

/** What the database holds about one issue, read in one snapshot. Codes, numbers and times only. */
/** The place that a person gave an issue or a pull request. */
export interface GivenPlace {
  readonly kind: "next" | "position" | "not-now";
  readonly position: number | null;
}
export function givenPlaceSentence(given: GivenPlace | null | undefined): string | null {
  if (given == null) return null;
  if (given.kind === "next") return "A person put it next.";
  if (given.kind === "not-now") return "A person said not now.";
  return `A person put it at position ${String(given.position)}.`;
}

export interface IssueFacts {
  /** The code host by its name in the configuration. */
  readonly forge: string;
  /** Immutable repository id, used only to read this issue's work history. */
  readonly repoId: string;
  readonly repo: string;
  readonly issue: number;
  /** In the line when Hail last chose what comes next. Null or absent: not known, or not in the line. */
  readonly place?: number | null;
  /** Of a person, when one gave it. */
  readonly order?: GivenPlace | null;
  readonly state: BuildItemState;
  /** Whether the build result is saved. The result text stays in the build row. */
  readonly hasBuildResult: boolean;
  readonly reason: string | null;
  /** When a maintainer set the build label, as the code host said. */
  readonly optedAt: Date | null;
  /** What happened and when, newest first. Only events whose own time is stored. */
  readonly path?: readonly {
    readonly step: "opted-in" | "planned" | "built";
    readonly at: Date;
  }[];
  /** The last change of the row. */
  readonly updatedAt: Date;
  readonly nextTryAt: Date | null;
  readonly questionAt: Date | null;
  readonly planNumber: number;
  readonly pullNumber: number | null;
  readonly parentIssue: number | null;
  readonly part: number | null;
  readonly parts: readonly {
    readonly number: number;
    readonly issue: number | null;
    readonly done: boolean;
  }[];
  readonly waitsFor: number | null;
  readonly attempts: number;
  readonly round: number;
  readonly held: boolean;
  /** The claimed job of the issue, or else the one that is due first. */
  readonly job: Omit<NonNullable<StatusFacts["job"]>, "kind"> | null;
  readonly agent: StatusFacts["agent"];
}

export interface IssueStatus {
  readonly state: IssueStatusState;
  readonly who: WhoActs;
  readonly cause: string;
  readonly code: string | null;
  /** `assumption`: it looks like it, but a slow worker would look the same. */
  readonly certainty: "certain" | "assumption";
  readonly since: Date | null;
  /** When Hail looks at the issue again by itself; null when nothing is planned. */
  readonly nextLookAt: Date | null;
  /** What the agent does right now. */
  readonly doing: string | null;
  /** The word that moves it, to be written on the issue. */
  readonly command: string | null;
  /** The issue in front of this part, only while that is what it waits for. */
  readonly waitsFor: number | null;
  readonly unknown: readonly string[];
}

export interface IssueCommandWords {
  readonly answer: string;
  readonly approve: string;
}

const DEFAULT_WORDS: IssueCommandWords = { answer: "bot:answer", approve: "bot:approve" };

/** Questions that an approval settles. Any other question needs an answer. */
const APPROVALS: ReadonlySet<string> = new Set([
  "build-needs-approval",
  "build-plan-approval",
  "build-split-approval",
]);
/** Ends that a person caused or that need nobody. */
const NOBODY_ENDS: ReadonlySet<string> = new Set([
  "build-label-gone",
  "build-parent-closed",
  "build-parent-gone",
  "issue-absent",
  "issue-closed",
]);
/** Nothing stands against these: only the turn has not come yet. */
const IN_LINE: ReadonlySet<string> = new Set([
  "build-new-round",
  "build-not-next",
  "build-opted-in",
  "build-plan",
  "build-planned",
  "build-ready",
]);
/** Reasons to wait that do not end by themselves, and who ends them. */
const WAITS_FOR: ReadonlyMap<string, WhoActs> = new Map([
  ["build-disabled", "operator"],
  ["build-no-agent", "operator"],
  ["build-not-opted-in", "maintainer"],
  ["build-parent-not-opted-in", "maintainer"],
  ["build-unsupported", "operator"],
  ["issue-repository-moved", "operator"],
]);
/** States of a row in which an agent can be at work. */
const AT_WORK: ReadonlySet<BuildItemState> = new Set(["planning", "building", "opening"]);
/** Answers that wait for a person, or for nothing any more. */
const PERSONS: ReadonlySet<IssueStatusState> = new Set([
  "needs-answer",
  "needs-approval",
  "stopped",
  "done",
]);
const LATE = " The next look at it is late, so Hail has not read what was written since.";
const UNKNOWN_REASON = "The reason is not known here. It stands on the issue, or in Hail's log.";
/** What a state says when the row names no reason. */
const PLAIN: Readonly<Record<BuildItemState, string>> = {
  waiting: "build-opted-in",
  planning: "build-plan",
  question: "build-question",
  ready: "build-ready",
  split: "build-split",
  building: "build-building",
  opening: "build-opening",
  open: "build-open",
  stopped: "build-stopped",
  done: "build-done",
};

type Answer = Pick<IssueStatus, "state" | "who"> &
  Partial<Pick<IssueStatus, "code" | "cause" | "certainty" | "since" | "command">>;

const stuck = (cause: string, since: Date): Answer => ({
  ...{ state: "stuck", who: "operator", code: null, certainty: "assumption", cause, since },
});

/** A job that nobody works on although somebody should, whatever the row says. */
function lost({ job }: IssueFacts, readAt: Date): Answer | null {
  if (job === null) return null;
  const lastSign = job.lastSign ?? job.since;
  if (!jobLooksStuck({ claimed: job.claimed, lastSign, dueAt: job.dueAt, readAt })) return null;
  return job.claimed
    ? stuck(
        "The worker at this issue gives no sign of life. Another one takes over, if one runs.",
        lastSign,
      )
    : stuck(
        "No worker has taken up the next look at this issue. All are busy, or none is running.",
        job.dueAt,
      );
}

/** An agent that gave no output for longer than it may be silent, by the rule for pull requests. */
function silent({ state, job, agent }: IssueFacts, now: Date): Answer | null {
  if (!AT_WORK.has(state) || job?.claimed !== true || agent === null) return null;
  if (!agentLooksSilent(agent, now.getTime())) return null;
  return stuck(
    "The AI agent at this issue has given no sign for long. It may hang, or think.",
    agent.lastOutputAt ?? agent.startedAt,
  );
}

function answerOf(facts: IssueFacts, code: string, words: IssueCommandWords): Answer {
  const { state, job, planNumber } = facts;
  if (facts.held && state !== "done" && state !== "stopped")
    return { state: "waiting", who: "maintainer", code: "build-held" };
  switch (state) {
    case "question": {
      const since = facts.questionAt ?? facts.updatedAt;
      if (!APPROVALS.has(code))
        return { state: "needs-answer", who: "maintainer", since, command: words.answer };
      const command = planNumber > 1 ? `${words.approve} ${String(planNumber)}` : words.approve;
      return { state: "needs-approval", who: "maintainer", since, command };
    }
    case "stopped":
      return { state, who: NOBODY_ENDS.has(code) ? "nobody" : "maintainer" };
    case "done":
    case "split":
      return { state, who: "nobody" };
    case "open":
      return { state: "pull-request-open", who: "nobody" };
    case "planning":
    case "opening":
      if (job?.claimed === true) return { state: "working", who: "nobody", since: job.since };
      return { state: "queued", who: "nobody" };
    case "building":
      if (facts.hasBuildResult)
        return {
          state: "queued",
          who: "nobody",
          cause: "The build result is saved. Hail opens its pull request next.",
        };
      if (job?.claimed === true) return { state: "working", who: "nobody", since: job.since };
      return { state: "queued", who: "nobody" };
    case "waiting":
    case "ready":
      // A look that runs now changes nothing about what the issue waits for.
      if (!IN_LINE.has(code)) return { state: "waiting", who: WAITS_FOR.get(code) ?? "nobody" };
      return { state: "queued", who: "nobody", since: facts.optedAt ?? facts.updatedAt };
  }
}

/** Derive one issue's status. It repeats no text of an issue, a plan, a person or an agent. */
export function issueStatusOf(
  facts: IssueFacts,
  now: Date,
  words: IssueCommandWords = DEFAULT_WORDS,
): IssueStatus {
  const { state, job, agent, held } = facts;
  const own = held && state !== "done" && state !== "stopped" ? "build-held" : facts.reason;
  const code = own ?? PLAIN[state];
  const said = explainReason(code);
  // Without the reason, neither a place in the line nor a word that helps is guessed.
  const plain = answerOf(facts, code, words);
  const row = said.known
    ? plain
    : { ...plain, command: null, cause: code === "" ? UNKNOWN_REASON : said.sentence };
  const late = lost(facts, now);
  // Where a person has the next word, a slow queue does not take it away.
  const theirs = PERSONS.has(row.state) || own === "build-held";
  const found = theirs ? row : (late ?? silent(facts, now) ?? row);
  const waits = code === "build-part-waiting" && found.state === "waiting";
  const next = job !== null ? (job.claimed ? null : job.dueAt) : facts.nextTryAt;
  return {
    state: found.state,
    who: found.who,
    cause: `${found.cause ?? said.sentence}${theirs && late !== null ? LATE : ""}`,
    code: found.code === undefined ? safeCode(code) : found.code,
    certainty: found.certainty ?? "certain",
    since: found.since ?? facts.updatedAt,
    nextLookAt: next,
    doing:
      AT_WORK.has(state) && job?.claimed === true && agent !== null
        ? doingOf(agent, now.getTime())
        : null,
    command: found.command ?? null,
    waitsFor: waits ? facts.waitsFor : null,
    unknown: [
      ...(said.known ? [] : ["the reason"]),
      ...(state === "open" && facts.pullNumber === null ? ["the pull request"] : []),
      ...(waits && facts.waitsFor === null ? ["which issue it waits for"] : []),
    ],
  };
}

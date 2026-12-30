import type { GivenPlace } from "./issueStatus.js";
import { DEFAULT_IDLE_TIMEOUT_MS } from "../util/idleTimeout.js";
import { describeRun } from "./runActivity.js";
import type { ShadowOutcome } from "./shadowDecisions.js";
import { explainReason, safeCode } from "./statusReasons.js";
import type { WhoActs } from "./statusReasons.js";
import type { OpenToolCall } from "./types.js";

/** What the database holds about one pull request, read in one snapshot. Codes, commits and times only. */
export interface StatusFacts {
  /** What happened and when, newest first. Only events whose own time is stored. */
  readonly path?: readonly {
    readonly step: "opted-in" | "review-passed" | "changes-requested" | "merged" | "closed";
    readonly at: Date;
  }[];
  readonly threadKey: string;
  readonly repo: string;
  readonly number: number;
  /** The place in the merge line that a person gave it. */
  readonly order?: GivenPlace | null;
  /** The newest head Hail has seen; null when it recorded none. */
  readonly head: string | null;
  readonly closedAt: Date | null;
  /** The mode Hail works in for it. Null: it is not opted in. */
  readonly shadow: boolean | null;
  readonly optedInAt: Date | null;
  /** The job that says most about it: by {@link jobRank}, then the claimed one, then the one that is due first. */
  readonly job: {
    readonly kind: string;
    readonly claimed: boolean;
    readonly since: Date;
    readonly dueAt: Date;
    /** The worker's last sign of life. */
    readonly lastSign: Date | null;
    readonly waitReason: string | null;
  } | null;
  /** The agent that the claimed job runs. `lastOutputAt` is null before its first output. */
  readonly agent: {
    readonly startedAt: Date;
    readonly lastOutputAt: Date | null;
    /** The tool call that is open longest. */
    readonly tool: OpenToolCall | null;
    /** How long it may be silent; null when the row does not say. */
    readonly idleLimitMs: number | null;
  } | null;
  readonly wait: {
    readonly reason: string;
    readonly since: Date;
    readonly until: Date | null;
    /** Of a wait for a turn: who goes first, and whether both change the same files for certain. */
    readonly front?: { readonly number: number; readonly shared: boolean } | null;
  } | null;
  /** The stop that was announced at this head, in this mode. */
  readonly stop: {
    readonly reason: string;
    readonly at: Date;
    /** The limit that would have stopped a retry at once when the notice was written. Null: none was found. */
    readonly retryLimit: string | null;
    /** No `extend` lifts that limit. */
    readonly retryAtCeiling: boolean;
    /** The newest `extend` given at this head, in this mode. */
    readonly extendedAt: Date | null;
  } | null;
  /** The newest look at the merge conditions, in live mode. */
  readonly gate: {
    readonly head: string | null;
    readonly at: Date;
    readonly reasons: readonly string[];
  } | null;
  /** What shadow mode would have done at this head. */
  readonly decision: {
    readonly outcome: ShadowOutcome;
    readonly because: readonly string[];
    readonly onlyIf: readonly string[];
    readonly at: Date;
  } | null;
  readonly lastJob: {
    readonly reason: string | null;
    readonly at: Date;
  } | null;
  readonly holds: { readonly count: number; readonly since: Date } | null;
  /** A person switched Hail off with a comment, and no later opt-in answered it. */
  readonly off: {
    /** When the comment said so; null when that is not known. */
    readonly since: Date | null;
    /** The same, or else when Hail took note of it: it is off at least since then. */
    readonly notedAt: Date;
    /** Whether Hail knows who it was. The name is never read. */
    readonly byKnown: boolean;
    /** The newest `on` after it that did not count. */
    readonly refusedOn: { readonly reason: string; readonly at: Date } | null;
  } | null;
  /** The newest verdict of each source, at whatever commit it is about. */
  readonly reviews: readonly {
    readonly source: string;
    readonly verdict: string;
    readonly head: string;
    readonly at: Date;
  }[];
  /** What Hail did for certain: `merge` and `fix-push` effects that are confirmed, never in shadow mode. */
  readonly done: readonly {
    readonly what: "merged" | "fix-pushed";
    readonly head: string;
    readonly at: Date;
  }[];
  /** How the pull request stood when the repository was last polled; null without polling. */
  readonly polled: { readonly at: Date; readonly state: string | null } | null;
  /** Whether any worker process is running. Null when none has ever signed in. */
  readonly workerRunning: boolean | null;
}

/** In the order in which a person should look at them. */
export const STATUS_STATES = [
  "needs-you",
  "stuck",
  "held",
  "paused",
  "ready",
  "working",
  "queued",
  "waiting",
  "unknown",
  "off",
  "not-opted-in",
  "merged",
  "closed",
] as const;

export type StatusState = (typeof STATUS_STATES)[number];

/** How a pull request stands. Every text in it is a fixed sentence of Hail. */
export interface Status {
  readonly state: StatusState;
  readonly who: WhoActs;
  readonly cause: string;
  /** The stored code behind `cause`, or null where the state itself is the cause. */
  readonly code: string | null;
  /** `assumption`: it looks like this, and the stored facts do not prove it. */
  readonly certainty: "fact" | "assumption";
  readonly since: Date | null;
  /** What the agent does now, as `hail runs` says it. Null when none is at work, or its worker gives no sign. */
  readonly doing: string | null;
  /** What Hail does next by itself, and when it is due. */
  readonly next: { readonly step: string; readonly at: Date | null } | null;
  /** What a person can write or run to move it. Never run by Hail. */
  readonly command: string | null;
  /** True when `command` holds a default word, because nobody said how the repository calls it. */
  readonly defaultWord: boolean;
  /** The conditions that stand against the merge, and the commit they were read at. */
  readonly gate: {
    readonly head: string | null;
    readonly forThisHead: boolean;
    readonly at: Date;
    readonly reasons: readonly { readonly code: string | null; readonly sentence: string }[];
  } | null;
  /** Why the newest `on` since the pull request was switched off did not count. */
  readonly refusedOn: {
    readonly code: string | null;
    readonly sentence: string;
    readonly at: Date;
  } | null;
  /** What Hail does not know and says so. */
  readonly unknown: readonly string[];
}

/** A worker that gave no sign of life for longer looks dead: eight missed beats. */
export const SILENT_WORKER_MS = 120_000;
/** A step or a wait that is due this long and not taken up is worth a word. */
export const OVERDUE_MS = 300_000;

/** Shared liveness rule for claimed work and due jobs, including issue builds. */
export function jobLooksStuck(input: {
  readonly claimed: boolean;
  readonly lastSign: Date;
  readonly dueAt: Date;
  readonly readAt: Date;
}): boolean {
  return input.claimed
    ? input.readAt.getTime() - input.lastSign.getTime() > SILENT_WORKER_MS
    : input.readAt.getTime() - input.dueAt.getTime() > OVERDUE_MS;
}

const STEPS: Readonly<Record<string, string>> = {
  "run.build-look": "looking at an issue",
  "run.internal-review": "the review",
  "run.external-review": "the external review",
  "run.external-agent": "the external review by an agent",
  "run.fixer": "a fix",
  "run.merge": "the check of the merge conditions",
  "run.resolve-conflict": "resolving a conflict",
  "run.update-branch": "the update of the branch",
  "run.measure": "measuring the change",
  "run.scan": "the security scan",
  "run.notice": "posting a notice",
  "run.cleanup-workspace": "cleaning up",
  "run.review-check": "correcting Hail's own check",
};

/** A step in words. Everything else that is queued is an event of the code host. */
export const stepName = (kind: string): string => STEPS[kind] ?? "reading an event";

/** Jobs that carry nothing forward. */
export const HOUSEKEEPING: readonly string[] = [
  "run.notice",
  "run.cleanup-workspace",
  "run.review-check",
];

/** How much a job says about its pull request, 0 the most: a step of the loop, an event that may lead to one, housekeeping. */
export function jobRank(kind: string): 0 | 1 | 2 {
  return HOUSEKEEPING.includes(kind) ? 2 : kind.startsWith("run.") ? 0 : 1;
}

/** The words of the commands that an answer can name. A repository may have words of its own. */
export interface CommandWords {
  readonly retry: string;
  readonly extend: string;
  readonly unhold: string;
  readonly clearReview: string;
  readonly on: string;
}

const DEFAULT_WORDS: CommandWords = {
  ...{ retry: "bot:retry", extend: "bot:extend", unhold: "bot:unhold" },
  ...{ clearReview: "bot:clear-review", on: "bot:on" },
};

/** The place of a word in a command, filled in by {@link statusOf}. */
const WORD = /\{(retry|extend|unhold|clearReview|on)\}/u;
const RETRY = "comment on the pull request: {retry}";
const EXTEND = "comment on the pull request: {extend}";

/** What a person can write for a stop, with a place for the word. */
function commandFor(code: string): string {
  if (/^limit-|^no-progress-|^size-limit$/u.test(code)) {
    return EXTEND;
  }
  if (code === "hold") return "comment on the pull request: {unhold}";
  // A second try does not lift a request for changes.
  if (/^(queue-)?changes-requested$/u.test(code)) {
    return "let the person who asked for changes approve, or comment on the pull request: {clearReview} <review id> (the id is in Hail's notice, or in: hail decisions show)";
  }
  if (code === "kill-switch") return "the operator runs: hail kill-switch off";
  if (/^base-changes-(?:lost|uncompared)(?:-[0-9a-f]{12})?$/u.test(code)) {
    return "merge the base again and keep its side, or restore the lines, or accept the loss with the command in Hail's notice";
  }
  if (/^agent-paused$|^external-agent-waits$|^runners-paused|^budget|^provider-/u.test(code)) {
    return "the operator runs: hail breaker list";
  }
  return RETRY;
}

/**
 * What a person can write for the stop that was announced at this head. Where
 * a limit ruled the retry out, it is what lifts that limit. That was a fact
 * when the notice was written: an `extend` given afterwards makes it void.
 */
function commandForStop(stop: NonNullable<StatusFacts["stop"]>): string {
  const usual = commandFor(stop.reason);
  const { retryLimit, extendedAt } = stop;
  if (usual !== RETRY || retryLimit === null || (extendedAt !== null && extendedAt > stop.at)) {
    return usual;
  }
  if (!stop.retryAtCeiling) return EXTEND;
  return retryLimit.endsWith("-per-head")
    ? "push a new commit: no command lifts the limit at this one"
    : /^limit-(?:pr|file)-|^size-/u.test(retryLimit)
      ? "make the change smaller, as the notice says, and push: no command lifts the limit"
      : "finish it by hand, or open a new pull request: no command lifts the limit that a retry would reach";
}

type Optional = "certainty" | "code" | "doing" | "next" | "command";
type Answer = Omit<Status, "defaultWord" | "gate" | "refusedOn" | "unknown" | Optional> &
  Partial<Pick<Status, Optional>>;

/** A stored code as the cause. A person who has to act is named, also where the code alone names nobody. */
function because(state: StatusState, code: string, since: Date, person: boolean): Answer {
  const { who, sentence } = explainReason(code);
  const acts = person && who === "nobody" ? "maintainer" : who;
  const command = person ? commandFor(code) : null;
  return { state, who: acts, cause: sentence, code: safeCode(code), since, command };
}

const nobody = (state: StatusState, cause: string, since: Date | null): Answer => ({
  ...{ state, who: "nobody", cause, since },
});

/** The words for a run at work. A tool's name is one word, or it is not a name. */
export function doingOf(agent: NonNullable<StatusFacts["agent"]>, now: number): string {
  const { startedAt, lastOutputAt, tool, idleLimitMs } = agent;
  const named = tool === null || /^\w{1,40}$/u.test(tool.name) ? tool : { ...tool, name: "other" };
  return describeRun({
    ...{ startedAt, lastActivityAt: lastOutputAt, tool: named, idleLimitMs, readAt: new Date(now) },
    ...{ state: "running", supervised: true, finishedAt: null, failure: null, ended: null },
  });
}

/** Whether an agent has been silent for longer than it may be. */
export function agentLooksSilent(agent: NonNullable<StatusFacts["agent"]>, now: number): boolean {
  const output = agent.lastOutputAt ?? agent.startedAt;
  return now - output.getTime() > (agent.idleLimitMs ?? DEFAULT_IDLE_TIMEOUT_MS);
}

/** A job that a worker holds: at work, or silent for so long that it looks lost. */
function claimed(facts: StatusFacts, job: NonNullable<StatusFacts["job"]>, now: number): Answer {
  const step = stepName(job.kind);
  const sign = job.lastSign ?? job.since;
  if (jobLooksStuck({ claimed: true, lastSign: sign, dueAt: job.dueAt, readAt: new Date(now) })) {
    return {
      ...{ state: "stuck", who: "operator", since: sign, certainty: "assumption" },
      cause: `The worker that does ${step} gives no sign of life. Another one takes over, if one runs.`,
    };
  }
  const { agent } = facts;
  if (agent === null) return nobody("working", `Hail is at work: ${step}.`, job.since);
  const doing = doingOf(agent, now);
  const output = agent.lastOutputAt ?? agent.startedAt;
  if (agentLooksSilent(agent, now)) {
    return {
      doing,
      ...{ state: "stuck", who: "operator", since: output, certainty: "assumption" },
      cause: `The AI agent that does ${step} has given no sign for long. It may hang, or think.`,
    };
  }
  return { ...nobody("working", `Hail is at work: ${step}.`, job.since), doing };
}

const NOT_TAKEN_UP = {
  running: "A worker is running, so it is busy, or it lacks what this step needs.",
  none: "No worker is running now.",
  unknown: "All are busy, or none is running.",
};

function queued(facts: StatusFacts, job: NonNullable<StatusFacts["job"]>, now: number): Answer {
  const next = { step: stepName(job.kind), at: job.dueAt };
  if (job.waitReason?.startsWith("runners-paused") === true) {
    const paused = because("paused", "runners-paused", job.since, false);
    return { ...paused, next, command: commandFor("runners-paused") };
  }
  const due = job.dueAt.getTime();
  if (
    jobLooksStuck({
      claimed: false,
      lastSign: job.lastSign ?? job.since,
      dueAt: job.dueAt,
      readAt: new Date(now),
    })
  ) {
    const { workerRunning: runs } = facts;
    const why = NOT_TAKEN_UP[runs === null ? "unknown" : runs ? "running" : "none"];
    return {
      ...{ state: "queued", who: "operator", since: job.dueAt, certainty: "assumption", next },
      cause: `No worker has taken up ${next.step}. ${why}`,
    };
  }
  if (due > now && job.waitReason !== null) {
    return { ...because("queued", job.waitReason, job.since, false), next };
  }
  return { ...nobody("queued", `Next is ${next.step}.`, job.since), next };
}

function decided(facts: StatusFacts): Answer | null {
  const { decision, gate, head } = facts;
  if (decision !== null) {
    const { at, onlyIf } = decision;
    const [first] = [...decision.because, ...onlyIf];
    // The person who merges meets the rules Hail cannot read: the code host holds them against the merge.
    const open = onlyIf.filter((code) => code !== "unchecked-on-this-forge");
    const byHand = open.length > 0 && open.every((code) => code === "manual");
    if (decision.outcome === "would-merge") {
      return nobody("ready", "Every condition holds. Hail would have merged it.", at);
    }
    if (first === undefined) return null;
    if (byHand && decision.because.length === 0) return because("ready", first, at, false);
    const waits = decision.outcome === "would-merge-if";
    return because(waits ? "waiting" : "needs-you", first, at, !waits);
  }
  const [reason] = gate !== null && gate.head === head ? gate.reasons : [];
  if (gate === null || (reason !== "manual" && reason !== "merge-marked-ready")) return null;
  return { ...because("ready", reason, gate.at, false), command: "merge it on the code host" };
}

function answer(facts: StatusFacts, now: number): Answer {
  const { job, wait, stop, holds, lastJob } = facts;
  const merged = facts.done.find(({ what }) => what === "merged");
  if (merged !== undefined) return nobody("merged", "Hail merged it.", merged.at);
  if (facts.polled?.state === "merged") {
    return nobody(
      "merged",
      "It was merged, and not by Hail. The code host said so at the last look.",
      facts.closedAt,
    );
  }
  if (facts.closedAt !== null) {
    return nobody(
      "closed",
      "It is closed. Hail does not know whether it was merged.",
      facts.closedAt,
    );
  }
  if (facts.off !== null) {
    const cause =
      "A person switched Hail off here with a comment. It does nothing until somebody who may opt pull requests in switches it on.";
    const command = "comment on the pull request: {on}";
    return { ...nobody("off", cause, facts.off.since), command };
  }
  if (facts.shadow === null) {
    return {
      ...because("not-opted-in", "not-opted-in", facts.optedInAt ?? new Date(now), false),
      since: null,
    };
  }
  const planned = (it: NonNullable<StatusFacts["job"]>): Answer =>
    it.claimed ? claimed(facts, it, now) : queued(facts, it, now);
  const step = job !== null && jobRank(job.kind) === 0 ? job : null;
  if (step?.claimed === true) return planned(step);
  if (holds !== null) return because("held", "hold", holds.since, true);
  // Somebody asked for a step after the stop: `bot:fix` and `bot:review` leave its record standing.
  if (stop !== null && !(step !== null && step.since > stop.at)) {
    return { ...because("needs-you", stop.reason, stop.at, true), command: commandForStop(stop) };
  }
  if (job !== null && jobRank(job.kind) < 2) return planned(job);
  const over = wait?.until != null && now - wait.until.getTime() > OVERDUE_MS;
  if (wait !== null && !over) {
    const next = { step: "looking again", at: wait.until };
    const waiting = because("waiting", wait.reason, wait.since, false);
    const { front } = wait;
    if (front == null) return { ...waiting, next };
    const which = front.shared ? "which changes the same files" : "which goes first";
    return {
      ...waiting,
      cause: `It waits for #${String(front.number)}, ${which} (\`queue.conflict_order\`).`,
      next,
    };
  }
  // The notice that ends the wait is on its way.
  if (wait !== null && job !== null) return planned(job);
  if (wait !== null) {
    return {
      ...{
        state: "stuck",
        who: "operator",
        since: wait.until,
        code: safeCode(wait.reason),
        command: RETRY,
      },
      cause: `A wait is over and nobody took it up. It waited for this: ${explainReason(wait.reason).sentence}`,
    };
  }
  const settled = decided(facts);
  if (settled !== null) return settled;
  if (job !== null) return planned(job);
  return {
    ...{ state: "stuck", who: "maintainer", since: lastJob?.at ?? facts.optedInAt, command: RETRY },
    code: safeCode(lastJob?.reason ?? ""),
    cause: `Nothing is planned for it, so nobody will go on with it.${
      lastJob?.reason == null
        ? ""
        : ` The last step said: ${explainReason(lastJob.reason).sentence}`
    }`,
  };
}

/**
 * How one pull request stands: who must act, why and since when. Pure, and
 * the same for shadow and live mode.
 *
 * Invariants:
 * - Merged and pushed come only from a confirmed effect or from the code
 *   host's own word, never from a job that ended.
 * - What stands against the merge is given with its commit, and
 *   `forThisHead` is false when that is not the current one.
 * - What only looks so is an `assumption`; what is not known is in `unknown`.
 * - A stop is over once a step was queued after it. Housekeeping is named only
 *   when there is nothing else to say.
 * - It holds no text of a pull request, a person or a code host.
 * - A word to write is the one of `words`, or a default one and `defaultWord`
 *   says so: a word that Hail does not listen to moves nothing.
 */
export function statusOf(facts: StatusFacts, now: Date, words: CommandWords | null = null): Status {
  const { head, decision, gate, polled } = facts;
  const found = answer(facts, now.getTime());
  const command = found.command ?? "";
  const over = ["merged", "closed", "not-opted-in"].includes(found.state);
  const reasons = (codes: readonly string[]) =>
    [...new Set(codes)].map((code) => ({
      code: safeCode(code),
      sentence: explainReason(code).sentence,
    }));
  const conditions =
    decision !== null
      ? { head, at: decision.at, codes: [...decision.because, ...decision.onlyIf] }
      : gate !== null && { head: gate.head, at: gate.at, codes: gate.reasons };
  const on = found.state === "off" ? (facts.off?.refusedOn ?? null) : null;
  return {
    refusedOn: on && {
      ...{ code: safeCode(on.reason), sentence: explainReason(on.reason).sentence, at: on.at },
    },
    ...{ code: null, certainty: "fact", doing: null, next: null, command: null },
    ...found,
    command:
      command.replace(WORD, (_, name: keyof CommandWords) => (words ?? DEFAULT_WORDS)[name]) ||
      null,
    defaultWord: words === null && WORD.test(command),
    gate: conditions
      ? {
          ...{ head: conditions.head, at: conditions.at, reasons: reasons(conditions.codes) },
          forThisHead: head !== null && conditions.head === head,
        }
      : null,
    unknown: over
      ? []
      : [
          ...(found.state === "off" && facts.off?.since === null
            ? ["when it was switched off"]
            : []),
          ...(found.state === "off" && facts.off?.byKnown === false ? ["who switched it off"] : []),
          ...(head === null ? ["the current commit"] : []),
          `whether a newer commit came after ${polled === null ? "the last event from the code host" : "the last look at the repository"}`,
          ...(conditions ? [] : ["the merge conditions: they were not looked at yet"]),
        ],
  };
}

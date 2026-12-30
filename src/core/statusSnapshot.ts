/**
 * What every view of Hail outside the command line shows. Pure.
 *
 * It may leave the machine. So each key is written out here, and what is not
 * in this file does not get out: codes, Hail's own sentences, numbers, times,
 * names of repositories, and the model and effort of a run. Never a title, a
 * branch, a comment, a file, a person, a machine, or a name that the operator
 * gave to an agent, a reviewer, a sign-in or a budget. The one exception is
 * `command`: it holds the command word of the
 * repository, because a person needs that word to act.
 */
import { explainReason, publicCode } from "./statusReasons.js";
import type { WhoActs } from "./statusReasons.js";
import { SILENT_WORKER_MS, STATUS_STATES } from "./status.js";
import type { StatusState } from "./status.js";
import { ISSUE_STATUS_STATES } from "./issueStatus.js";
import type { GivenPlace, IssueStatusState } from "./issueStatus.js";
import type { StatusList } from "./statusRead.js";
import { MOST_RUNS, plainName } from "./workRuns.js";
import type { StatusHealth } from "./statusHealth.js";
import type { WorkRun, WorkUsage } from "./workRuns.js";
import { formatIssueThreadKey } from "../util/threadKey.js";

export interface SnapshotEntry {
  readonly repository: string;
  readonly number: number;
  readonly place: number | null;
  readonly order: GivenPlace | null;
  readonly state: StatusState | IssueStatusState;
  readonly who: WhoActs;
  readonly cause: string;
  readonly code: string | null;
  /** `assumption`: it looks like it, but a slow worker would look the same. */
  readonly assumed: boolean;
  readonly since: Date | null;
  readonly next: Date | null;
  readonly doingSince: Date | null;
  readonly reviews: readonly {
    readonly source: "internal" | "external" | "decline";
    readonly verdict: "pass" | "changes" | "other";
    readonly forThisHead: boolean;
    readonly at: Date;
  }[];
  /** A whole sentence that says what a person can do. */
  readonly command: string | null;
  readonly kind: "pull-request" | "issue";
  /** Of a pull request: whether Hail only looks. Null: an issue, or not known. */
  readonly shadow: boolean | null;
  /** The issue in front of this part, while that is what it waits for. */
  readonly waitsFor: number | null;
  readonly pullRequest: number | null;
  readonly parent: number | null;
  readonly part: number | null;
  readonly parts: readonly {
    readonly number: number;
    readonly issue: number | null;
    readonly done: boolean;
  }[];
  /** What was run for it, newest first. */
  readonly runs: readonly WorkRun[];
  readonly usage: {
    readonly runs: number;
    readonly tokens: number;
    /** Of the runs whose cost is known; `unpriced` runs have none yet, or never. */
    readonly costUsd: number | null;
    readonly unpriced: number;
  };
  /** What happened, oldest first. Missing: not reported, because of an older Hail or for want of room. */
  readonly path?: readonly { readonly step: PathStep; readonly at: Date }[] | undefined;
}

/** What can stand in the path of an issue or pull request. Only what has a time of its own on record. */
export const PATH_STEPS = [
  "opted-in",
  "planned",
  "built",
  "review-passed",
  "changes-requested",
  "merged",
  "closed",
] as const;
/** The newest ones count. */
export const MOST_STEPS = 20;
export type PathStep = (typeof PATH_STEPS)[number];

export interface StatusSnapshot {
  readonly schema: 1;
  readonly readAt: Date;
  /** How often a new one is meant to come. */
  readonly everySeconds: number;
  readonly worker: {
    readonly state: "running" | "stopped" | "lost" | "unknown";
    readonly lastSign: Date | null;
  };
  /** `total` counts all; `counts` only what {@link StatusList} read, at most its limit. */
  readonly pullRequests: {
    readonly total: number;
    readonly shown: number;
    readonly counts: Readonly<Record<string, number>>;
    readonly entries: readonly SnapshotEntry[];
  };
  readonly issues: {
    readonly total: number;
    readonly shown: number;
    readonly counts: Readonly<Record<string, number>>;
    readonly entries: readonly SnapshotEntry[];
  };
  /** Null: not known, as from a Hail that did not report it. */
  readonly health: StatusHealth | null;
}

export interface SnapshotOptions {
  readonly everySeconds: number;
  readonly most?: number;
  /** The most runs of one entry. */
  readonly runMost?: number;
}

const UNKNOWN_REASON = "The reason is not known.";
/** External reviewers have names that the operator chose; all of them are `external`. */
function reviewSource(source: string): SnapshotEntry["reviews"][number]["source"] {
  if (source === "decline") return source;
  return source === "internal" || source === "internal-unpushed" ? "internal" : "external";
}
const reviewVerdict = (verdict: string): SnapshotEntry["reviews"][number]["verdict"] =>
  verdict === "pass" || verdict === "changes" ? verdict : "other";
/** Oldest first. A merge says that it was closed as well. */
function pathOf(steps: SnapshotEntry["path"] = []): NonNullable<SnapshotEntry["path"]> {
  const merged = steps.some(({ step }) => step === "merged");
  return steps
    .filter(({ step }) => !(merged && step === "closed"))
    .sort((a, b) => a.at.getTime() - b.at.getTime())
    .slice(-MOST_STEPS)
    .map(({ step, at }) => ({ step, at }));
}

/** A word of a fixed sentence, or a command word that looks like one. */
const PLAIN_WORD = /^[(<]?[a-z0-9/][a-z0-9:._/'-]{0,63}[)>,:]?$/iu;
/** What stands there when the repository chose a command word that is not plain. */
const SEE_NOTICE = "use the command in Hail's notice";

/**
 * What a person can do. It holds a word that the repository chose, which can
 * be any text without a space. So only words of a narrow shape get out.
 */
function plainCommand(command: string | null): string | null {
  if (command === null) return null;
  return command.split(" ").every((part) => PLAIN_WORD.test(part)) ? command : SEE_NOTICE;
}

/** The most reviews and parts of one entry. */
const MOST_REVIEWS = 10;
const MOST_PARTS = 20;

/** What a thread's runs were and used, key by key. */
function workOf(usage: WorkUsage | undefined, most: number): Pick<SnapshotEntry, "runs" | "usage"> {
  const runs = (usage?.runs ?? []).slice(0, most).map((run) => ({
    job: run.job,
    model: plainName(run.model),
    effort: plainName(run.effort),
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    ended: run.ended,
    tokens: run.tokens,
    costUsd: run.costUsd,
  }));
  return {
    runs,
    usage: {
      runs: usage?.runCount ?? 0,
      tokens: usage?.tokens ?? 0,
      costUsd: usage?.costUsd ?? null,
      unpriced: usage?.unpriced ?? 0,
    },
  };
}

/** Whether a worker is running. One that signed in nowhere is still seen by the job it holds. */
export function workerStateOf({
  entries,
  readAt,
  workers,
}: Pick<StatusList, "entries" | "readAt" | "workers">): StatusSnapshot["worker"] {
  const signs = entries.flatMap(({ facts: { job } }) =>
    job?.claimed === true ? [job.lastSign ?? job.since] : [],
  );
  const lastSign = [
    ...signs,
    ...(workers.lastSign === null ? [] : [workers.lastSign]),
  ].reduce<Date | null>((last, sign) => (last === null || sign > last ? sign : last), null);
  const held = signs.some((sign) => readAt.getTime() - sign.getTime() <= SILENT_WORKER_MS);
  if (workers.running > 0 || held) return { state: "running", lastSign };
  if (workers.lastSign === null) return { state: "unknown", lastSign };
  return { state: workers.stoppedCleanly ? "stopped" : "lost", lastSign };
}

/** The snapshot of one read. At most `most` entries of each kind; the totals stay true. */
export function snapshotOf(list: StatusList, options: SnapshotOptions): StatusSnapshot {
  const most = Math.max(0, Math.floor(options.most ?? 50));
  const runMost = Math.max(0, Math.min(MOST_RUNS, Math.floor(options.runMost ?? MOST_RUNS)));
  const prEntries = list.entries.slice(0, most).map(({ facts, status }): SnapshotEntry => ({
    repository: facts.repo,
    number: facts.number,
    place: null,
    order: facts.order ?? null,
    state: status.state,
    who: status.who,
    cause:
      status.code !== null && !explainReason(status.code).known ? UNKNOWN_REASON : status.cause,
    code: status.code === null ? null : publicCode(status.code),
    assumed: status.certainty === "assumption",
    since: status.since,
    next: status.next?.at ?? null,
    doingSince: status.doing === null ? null : (facts.agent?.startedAt ?? null),
    reviews: facts.reviews.slice(0, MOST_REVIEWS).map(({ source, verdict, head, at }) => ({
      source: reviewSource(source),
      verdict: reviewVerdict(verdict),
      forThisHead: head === facts.head,
      at,
    })),
    command: status.state === "not-opted-in" ? null : plainCommand(status.command),
    kind: "pull-request",
    shadow: facts.shadow,
    waitsFor: null,
    pullRequest: null,
    parent: null,
    part: null,
    parts: [],
    ...workOf(list.work.get(facts.threadKey), runMost),
    ...(runMost === 0 ? {} : { path: pathOf(facts.path) }),
  }));
  const issueEntries = list.issues.slice(0, most).map(({ facts, status }): SnapshotEntry => ({
    repository: facts.repo,
    number: facts.issue,
    place: facts.place ?? null,
    order: facts.order ?? null,
    state: status.state,
    who: status.who,
    cause:
      status.code !== null && !explainReason(status.code).known ? UNKNOWN_REASON : status.cause,
    code: status.code === null ? null : publicCode(status.code),
    assumed: status.certainty === "assumption",
    since: status.since,
    next: status.nextLookAt,
    doingSince: status.doing === null ? null : (facts.agent?.startedAt ?? null),
    reviews: [],
    command: plainCommand(
      status.command === null ? null : `comment on the issue: ${status.command}`,
    ),
    kind: "issue",
    shadow: null,
    waitsFor: status.waitsFor,
    pullRequest: facts.pullNumber,
    parent: facts.parentIssue,
    part: facts.part,
    parts: facts.parts
      .slice(0, MOST_PARTS)
      .map(({ number, issue, done }) => ({ number, issue, done })),
    ...workOf(list.work.get(formatIssueThreadKey(facts.forge, facts.repoId, facts.issue)), runMost),
    ...(runMost === 0 ? {} : { path: pathOf(facts.path) }),
  }));
  const counts = (
    states: readonly string[],
    values: ReadonlyMap<string, number>,
  ): Record<string, number> =>
    Object.fromEntries(
      states
        .filter((state) => (values.get(state) ?? 0) > 0)
        .map((state) => [state, values.get(state) ?? 0]),
    );
  return {
    schema: 1,
    readAt: list.readAt,
    everySeconds: options.everySeconds,
    worker: workerStateOf(list),
    pullRequests: {
      total: list.total,
      shown: prEntries.length,
      counts: counts(STATUS_STATES, list.counts),
      entries: prEntries,
    },
    issues: {
      total: list.issueTotal,
      shown: issueEntries.length,
      counts: counts(ISSUE_STATUS_STATES, list.issueCounts),
      entries: issueEntries,
    },
    health:
      list.health === null
        ? null
        : {
            pauses: list.health.pauses.map(({ program, reason, until }) => ({
              ...{ program, reason, until },
            })),
            mergingStopped: list.health.mergingStopped,
            oldestDue:
              list.health.oldestDue === null
                ? null
                : { job: list.health.oldestDue.job, since: list.health.oldestDue.since },
          },
  };
}

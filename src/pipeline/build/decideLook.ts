/** What to do with one issue after looking at it. Pure; the handler carries it out. */
import type { BuildItem } from "../../core/buildItems.js";
import type { Read } from "./facts.js";
import { mayBuild } from "./mayBuild.js";
import type { BuildCode, BuildFacts } from "./mayBuild.js";
import { mayStartNext } from "./mayStartNext.js";
import { rankBuilds } from "./rankBuilds.js";
import type { BuildOrder, RankItem } from "./rankBuilds.js";

export type LookIssue =
  | { readonly kind: "unread" }
  | { readonly kind: "absent"; readonly repositoryReadable: Read<boolean> }
  | { readonly kind: "pull" }
  | { readonly kind: "issue"; readonly number: number; readonly state: "open" | "closed" };

/** One stored row, and its place facts. Null: they could not be read. */
export interface LookRow {
  readonly row: BuildItem;
  readonly rank: RankItem | null;
}

export interface DecideLookInput {
  readonly enabled: boolean;
  readonly issue: LookIssue;
  /** `plannedDigest` is the text the stored plan was made for. */
  readonly facts: BuildFacts;
  /** When the build label was last set. */
  readonly optedInAt: Read<string>;
  readonly row: BuildItem | null;
  /** Every row of the repository, this issue's included. */
  readonly rows: readonly LookRow[];
  readonly order: BuildOrder;
  readonly maxOpenPrs: number;
  /** What `countOpenByHail` gives. Rows in `ready` and `building` are added here, without this issue's own. */
  readonly openCount: Read<number>;
  /** Another issue holds the planning slot, or a build runs. */
  readonly slotTaken: Read<boolean>;
  /** `build.attempts`. */
  readonly maxAttempts: number;
  readonly now: Date;
  /** Issues the host read as closed. A created part missing its row is finished only when listed here. */
  readonly closedIssues: ReadonlySet<number>;
  /** Created parts without a row that the host could not be asked about. */
  readonly unreadIssues: ReadonlySet<number>;
}

export type PlanCause = "first" | "again" | "answered" | "text changed" | "interrupted";

interface Said {
  /** Stored reason code. */
  readonly code: string;
  /** Plain words. */
  readonly sentence: string;
}

/**
 * - `ignore`: nothing is stored and nothing is said.
 * - `keep`: another step or a person has the issue; nothing changes.
 * - `wait`: nothing is decided. A row in `planning` leaves the slot for
 *   `waiting`; a row in `building` leaves for `ready`; any other row keeps its state. `at` is stored as the time of
 *   the next try, which also takes the row out of the order until then.
 * - `stop`: ends with one notice. Without a row, one is inserted as stopped,
 *   so that the notice is written once. It needs the time of its label, or a
 *   later label could never start a new round.
 * - `insert` and `new round`: store the row, then decide again.
 * - `publish`: a finished build has a place. Its pull request can be opened.
 * - `open`: go on with a pull request that is being opened. `stop` is what
 *   would end the issue now; it counts until Hail's label is on the pull request.
 * - `plan`: take the slot, or go on in it when `cause` is `interrupted`.
 */
export type LookDecision =
  | (Said & { readonly kind: "ignore" | "keep" | "stop" | "insert" | "publish" })
  | (Said & {
      readonly kind: "open";
      readonly stop: { readonly code: string; readonly sentence: string } | null;
    })
  | (Said & { readonly kind: "follow" })
  | (Said & { readonly kind: "wait"; readonly at?: Date })
  | (Said & { readonly kind: "ask" })
  | (Said & { readonly kind: "build"; readonly cause: BuildCause })
  | (Said & { readonly kind: "new round"; readonly round: number })
  | (Said & { readonly kind: "look at another"; readonly issue: number })
  | (Said & { readonly kind: "plan"; readonly round: number; readonly cause: PlanCause });

const say = <K extends LookDecision["kind"]>(kind: K, code: string, sentence: string) => ({
  kind,
  code,
  sentence,
});

const CODES: Readonly<Record<Exclude<BuildCode, "go">, string>> = {
  off: "build-disabled",
  closed: "issue-closed",
  "label-gone": "build-label-gone",
  "not-opted-in": "build-not-opted-in",
  "parent-gone": "build-parent-gone",
  "parent-closed": "build-parent-closed",
  "parent-not-opted-in": "build-parent-not-opted-in",
  "not-a-part": "build-not-a-part",
  "text-changed": "build-text-changed",
  "plan-outdated": "build-plan-outdated",
  "has-pull-request": "build-has-pull-request",
  unread: "issue-facts-unread",
};

/** Whether nothing more happens to this row by itself. */
export const finished = (row: Pick<BuildItem, "state">): boolean =>
  row.state === "done" || row.state === "stopped";

const keepAs = (row: BuildItem): LookDecision =>
  say("keep", `build-${row.state}`, `The issue stays ${row.state}.`);

/** A created part of an earlier split that is still being worked on. */
function partAtWork(
  row: BuildItem,
  rows: readonly LookRow[],
  closedIssues: ReadonlySet<number>,
): boolean {
  return row.parts.some((part) => {
    if (!part.created || part.done) return false;
    if (part.issue === null) return true;
    const child = rows.find((item) => item.row.issue === part.issue)?.row;
    return child === undefined ? !closedIssues.has(part.issue) : !finished(child);
  });
}

/** How often a finished issue is looked at again: for parts still at work, or a label time that is unread. */
export const PARTS_LOOK_MS = 30 * 60_000;

/** A finished row changes only through a label a maintainer set after it was opted in. */
function afterTheEnd(input: DecideLookInput, row: BuildItem): LookDecision {
  const { optedInAt, facts } = input;
  if (row.optedAt === null) return keepAs(row);
  // It may be a new label. Taken as none, the issue would lose its next look and the label with it.
  if (!optedInAt.ok)
    return {
      ...say("wait", CODES.unread, "The time of the build label could not be read."),
      at: new Date(input.now.getTime() + PARTS_LOOK_MS),
    };
  const again = Date.parse(optedInAt.value);
  if (Number.isNaN(again) || again <= row.optedAt.getTime()) return keepAs(row);
  const consent = mayBuild({ ...facts, plannedDigest: { ok: true, value: null } });
  if (consent.code === "unread") return unreadWait(input, CODES.unread, consent.reason);
  if (consent.outcome !== "go") return keepAs(row);
  if (partAtWork(row, input.rows, input.closedIssues)) {
    if (
      row.parts.some(({ issue, done }) => !done && issue !== null && input.unreadIssues.has(issue))
    )
      return unreadWait(input, CODES.unread, "A part of the earlier split could not be read.");
    return {
      ...say(
        "wait",
        "build-parts-at-work",
        "The new label waits until the parts of the earlier split are finished.",
      ),
      // Nothing about the parent happens when its last part ends, so it is looked at again.
      at: new Date(input.now.getTime() + PARTS_LOOK_MS),
    };
  }
  return {
    ...say("new round", "build-new-round", "A new label starts a new round."),
    round: row.round + 1,
  };
}

/** Why this row needs a plan now, or null when it does not. */
function causeOf(row: BuildItem, outdated: boolean): PlanCause | null {
  switch (row.state) {
    case "planning":
      // Only one job looks at an issue at a time, so the run that held the slot is gone.
      return "interrupted";
    case "waiting":
      return row.planNumber === 0 ? "first" : "again";
    case "ready":
      return outdated ? "text changed" : "first";
    case "question":
      if (outdated) return "text changed";
      return row.acceptedCommentId === null ? null : "answered";
    case "split":
    case "opening":
    case "open":
    case "done":
    case "stopped":
      return null;
    case "building":
      return outdated ? "text changed" : row.result === null ? "interrupted" : null;
  }
}

/** How long an issue with an unread fact stays out of the order before the next look. */
export const UNREAD_LOOK_MS = 5 * 60_000;

/** After this many builds whose worker was gone, a person is asked. */
export const MOST_LOST_RUNS = 3;
/** After this many first turns of the builder without a real end, a person is asked. */
export const MOST_BEGUN_TURNS = 3;

/** Why an issue is built now: the plan stands, or the worker that built it is gone. */
export type BuildCause = "first" | "interrupted";

function buildCauseOf(row: BuildItem, cause: PlanCause): BuildCause | null {
  if (row.state !== "ready" && row.state !== "building") return null;
  return cause === "first" || cause === "interrupted" ? cause : null;
}

/** A wait for a fact, with the time of the next look. It never shortens a longer wait. */
function unreadWait(input: DecideLookInput, code: string, sentence: string): LookDecision {
  const soon = new Date(input.now.getTime() + UNREAD_LOOK_MS);
  const set = input.row?.nextTryAt ?? null;
  return { ...say("wait", code, sentence), at: set !== null && set > soon ? set : soon };
}

/** Whether a row could take the slot now. Any other one has no place in the order. */
export function wantsSlot({ row }: Pick<LookRow, "row">, now: Date): boolean {
  return (
    row.state !== "planning" &&
    // It has the slot already.
    row.state !== "building" &&
    !saved(row) &&
    causeOf(row, false) !== null &&
    row.held === null &&
    (row.nextTryAt === null || row.nextTryAt <= now)
  );
}

/** Whether a finished build waits for its pull request. A result counts only for the plan it was built from. */
function saved(row: BuildItem): boolean {
  return (
    (row.state === "ready" || row.state === "building") &&
    row.result !== null &&
    row.result.planDigest === row.planDigest
  );
}

/** Whether a row has a place among the pull requests to come, and no build has to begin for it. */
const placedRow = (row: BuildItem): boolean => row.state === "ready" || saved(row);

/**
 * Whether a row stands in front of the ready ones. One that waits does only
 * while a place is left after all that are ready: it could not start, and
 * both would wait for each other.
 */
function mayGoFirst({ row }: LookRow, input: DecideLookInput): boolean {
  if (row.state === "ready" || !input.openCount.ok) return true;
  const ready = input.rows.filter((item) => placedRow(item.row)).length;
  return input.maxOpenPrs - input.openCount.value - ready > 0;
}

/** Whether it is this issue's turn. An issue that waits for something does not hold up the rest. */
function turn(input: DecideLookInput, issue: number): LookDecision | null {
  const own = input.rows.find(({ row }) => row.issue === issue);
  if ((own?.rank ?? null) === null)
    return unreadWait(input, "build-rank-unread", "The place of the issue could not be read.");
  // One that is ready has its place already, so the others that are ready do not take it away.
  const placed = input.row?.state === "ready";
  const ranked = lineOf(input, issue, placed);
  const mine = ranked.find(({ number }) => number === issue);
  if (input.row?.state !== "ready" && own?.rank?.waitsFor?.unseen === true)
    return unreadWait(
      input,
      "build-merge-unread",
      "The merge of the part before this one is not on the default branch yet.",
    );
  if (mine?.startable !== true)
    return say(
      "wait",
      "build-not-startable",
      mine?.reason ?? "The place of the issue could not be read.",
    );
  const first = ranked.find(({ startable }) => startable);
  if (first !== undefined && first.number !== issue)
    return {
      ...say("look at another", "build-not-next", "Another issue is first in line."),
      issue: first.number,
    };
  const coming = input.rows.filter(
    ({ row }) => row.issue !== issue && (placedRow(row) ? !placed : row.state === "building"),
  ).length;
  const room = mayStartNext({
    maxOpenPrs: input.maxOpenPrs,
    openCount: input.openCount.ok
      ? { ok: true, value: input.openCount.value + coming }
      : input.openCount,
    building: input.slotTaken,
  });
  return room.start ? null : say("wait", "build-no-room", room.reason);
}

/**
 * Those that want a slot, in the order of the line. `issue` belongs to it in
 * any case. `overtaking`: only those that may still go before one that is ready.
 */
function lineOf(input: DecideLookInput, issue: number | null, overtaking: boolean) {
  return rankBuilds(
    input.rows.flatMap((item) =>
      item.rank !== null &&
      (item.row.issue === issue ||
        (wantsSlot(item, input.now) && (!overtaking || mayGoFirst(item, input))))
        ? [item.rank]
        : [],
    ),
    input.order,
  );
}

/**
 * The place of each issue that could start, counted from 1. Null as long as
 * the rank of one of them is not known: its place could be anywhere.
 *
 * @param leaving the issue whose work starts now, so that it waits no more.
 */
export function placesOf(
  input: DecideLookInput,
  leaving: number | null,
): ReadonlyMap<number, number> | null {
  const unread = ({ row, rank }: LookRow): boolean => rank === null && row.issue !== leaving;
  if (input.rows.some((item) => unread(item) && wantsSlot(item, input.now))) return null;
  const waiting = lineOf(input, null, false).filter(
    ({ startable, number }) => startable && number !== leaving,
  );
  return new Map(waiting.map(({ number }, index) => [number, index + 1]));
}

/**
 * Decides one look at an issue. Known ends come first, an unread fact waits,
 * and the turn comes last. The mode plays no part: in shadow the caller logs
 * the decision and carries nothing out.
 */
export function decideLook(input: DecideLookInput): LookDecision {
  const { issue, row } = input;
  // Only the pull request itself ends it now, whatever became of the issue or
  // the settings. Every look follows it: a look that comes early was caused by
  // an event, and one too many only reads.
  if (row?.state === "open")
    return say("follow", "build-follow", "The pull request is open, so it is looked at.");
  const opening = (
    stop: { readonly code: string; readonly sentence: string } | null,
  ): LookDecision => ({
    ...say("open", "build-opening", "The saved result is ready to open."),
    stop,
  });
  if (!input.enabled) {
    if (row?.state === "opening")
      return opening({ code: CODES.off, sentence: "Building is off for this repository." });
    return say("ignore", CODES.off, "Building is off for this repository.");
  }
  if (issue.kind === "unread")
    return unreadWait(input, "issue-unreadable", "The issue could not be read.");
  if (issue.kind === "pull") {
    if (row?.state === "opening")
      return opening({ code: "issue-is-pull", sentence: "This number is a pull request." });
    return say("ignore", "issue-is-pull", "This number is a pull request.");
  }
  const gone = (code: string, sentence: string): LookDecision => {
    if (row?.state === "opening") return opening({ code, sentence });
    if (row === null) return say("ignore", code, sentence);
    return finished(row) ? keepAs(row) : say("stop", code, sentence);
  };
  if (issue.kind === "absent") {
    // Without the repository, a 404 only says that the access is lost.
    if (!issue.repositoryReadable.ok || !issue.repositoryReadable.value)
      return unreadWait(input, "issue-unreadable", "The issue could not be read.");
    return gone("issue-absent", "The issue is gone, and its repository can be read.");
  }
  if (issue.state === "closed") return gone(CODES.closed, "The issue is closed.");
  const { labelOn, parentConsent } = input.facts;
  // A part carries no label: it stands on its parent's.
  const root = parentConsent.ok && parentConsent.value === null;
  if (root && labelOn.ok && !labelOn.value)
    return gone(CODES["label-gone"], "The build label is no longer on the issue.");
  if (row !== null && finished(row)) return afterTheEnd(input, row);

  const consent = mayBuild(input.facts);
  const outdated = consent.code === "plan-outdated";
  if (consent.code !== "go" && !outdated) {
    const code = CODES[consent.code];
    if (row?.state === "opening") {
      if (consent.code === "unread") return unreadWait(input, code, consent.reason);
      return opening({ code, sentence: consent.reason });
    }
    if (consent.outcome === "stopped") return say("stop", code, consent.reason);
    if (consent.code === "unread") return unreadWait(input, code, consent.reason);
    return gone(code, consent.reason);
  }
  if (row === null)
    return say("insert", "build-opted-in", "A maintainer asked Hail to build this issue.");

  if (row.state === "opening") {
    if (row.held !== null) return say("wait", "build-held", "The issue is on hold.");
    return opening(outdated ? { code: CODES["plan-outdated"], sentence: consent.reason } : null);
  }

  if (saved(row) && row.held === null && !outdated) {
    // It has no turn to wait for any more, so the order says nothing about it but this.
    if (row.order?.kind === "not-now")
      return say("wait", "build-not-startable", "A person marked it not now.");
    if (!input.openCount.ok)
      return unreadWait(
        input,
        "build-open-count-unread",
        "The number of open pull requests could not be read.",
      );
    if (input.openCount.value >= input.maxOpenPrs) {
      return {
        ...say("wait", "build-no-place", "The limit of open pull requests has been reached."),
        at: new Date(input.now.getTime() + 10 * 60_000),
      };
    }
    return say("publish", "build-publish", "The saved result can be published.");
  }

  const cause = causeOf(row, outdated);
  // A saved build gives its place to others while a person holds the issue.
  if (row.state === "building" && row.held !== null)
    return say("wait", "build-held", "The issue is on hold.");
  if (cause === null) return keepAs(row);
  if (row.held !== null) return say("wait", "build-held", "The issue is on hold.");
  if ((row.failure?.run ?? 0) >= 2)
    return say("stop", "build-failure-repeated", "The same failure happened twice in a row.");
  if (row.attempts >= input.maxAttempts)
    return say("stop", "build-attempts-used", "Every attempt for this issue is used up.");
  const build = buildCauseOf(row, cause);
  if (build !== null && row.runsLost >= MOST_LOST_RUNS)
    return say("ask", "build-runs-lost", "Too many builds of this issue lost their worker.");
  if (build !== null && row.turnsBegun >= MOST_BEGUN_TURNS)
    return say("ask", "build-turns-spent", "The builder was asked too often without an end.");
  if (row.nextTryAt !== null && row.nextTryAt > input.now)
    return {
      ...say("wait", "build-retry-later", "The next attempt is not due yet."),
      at: row.nextTryAt,
    };
  const waits = cause === "interrupted" ? null : turn(input, issue.number);
  if (waits !== null) return waits;
  if (build !== null)
    return { ...say("build", "build-start", "It is this issue's turn to be built."), cause: build };
  return {
    ...say("plan", "build-plan", "It is this issue's turn to be planned."),
    round: row.round,
    cause,
  };
}

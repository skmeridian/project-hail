import { createHash } from "node:crypto";

import { isFullCommitId } from "../util/commitId.js";
import { storable } from "../util/storable.js";
import { isValidForgeId, isValidRepoSlug } from "../util/threadKey.js";
import type { JsonValue } from "./types.js";

/**
 * What Hail remembers about an issue it may build. One row per issue.
 * Every change is a compare-and-set on the state and a revision, so an
 * order change and a state change cannot both land from the same read.
 * Nothing calls this yet. Rows follow the immutable repository id through a rename.
 *
 * The pull request number stays empty until the host has assigned one.
 * Before the create call, the row is `opening` and already names the branch
 * and the marker, so a crash is repaired by finding that branch.
 * `pullState` is what the row says about that pull request. `done` does not
 * mean it merged.
 */

export const BUILD_ITEM_STATES = [
  "waiting",
  "planning",
  "ready",
  "split",
  "question",
  "building",
  "opening",
  "open",
  "stopped",
  "done",
] as const;

export type BuildItemState = (typeof BUILD_ITEM_STATES)[number];

/** Finished rows. `opening` is the crash-repair record and is never deleted. */
export const BUILD_ITEM_DELETABLE = [
  "done",
  "stopped",
] as const satisfies readonly BuildItemState[];

/** `not-now` is the stored spelling of "not now". */
export const BUILD_ORDER_KINDS = ["next", "position", "not-now"] as const;

export type BuildOrderKind = (typeof BUILD_ORDER_KINDS)[number];

export const BUILD_COMPLETIONS = ["full", "partial"] as const;

export type BuildCompletion = (typeof BUILD_COMPLETIONS)[number];

export const BUILD_PULL_STATES = ["open", "closed", "merged"] as const;

export type BuildPullState = (typeof BUILD_PULL_STATES)[number];

const MAX_PLAN = 65_536;
const MAX_INT = 2_147_483_647;
const DAY_MS = 24 * 60 * 60_000;
const CODE = /^[a-z][a-z0-9-]{0,39}$/u;
const HASH = /^[a-f0-9]{64}$/u;

/** E5: digest the normalized plan together with all facts that make it specific. */
export function buildPlanDigest(input: {
  readonly answer: JsonValue;
  readonly base: string;
  readonly issueTextDigest: string;
  readonly round: number;
}): string {
  if (
    !isFullCommitId(input.base) ||
    !HASH.test(input.issueTextDigest) ||
    !positiveInt(input.round)
  ) {
    throw new TypeError("build item: plan digest inputs are invalid");
  }
  return createHash("sha256")
    .update(
      canonicalJson({
        answer: input.answer,
        base: input.base,
        issueTextDigest: input.issueTextDigest,
        round: input.round,
      }),
      "utf8",
    )
    .digest("hex");
}

function canonicalJson(value: JsonValue): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Wait for an unread recorded pull only until the configured unread deadline. */
export function recordedPullMissing(input: {
  readonly startedAt: Date;
  readonly now: Date;
  readonly unreadWaitMs: number;
}): "wait" | "recorded-pull-missing" {
  if (
    Number.isNaN(input.startedAt.getTime()) ||
    Number.isNaN(input.now.getTime()) ||
    !Number.isSafeInteger(input.unreadWaitMs) ||
    input.unreadWaitMs < 0
  )
    throw new TypeError("build item: unread wait inputs are invalid");
  return input.now.getTime() - input.startedAt.getTime() >= input.unreadWaitMs
    ? "recorded-pull-missing"
    : "wait";
}

export interface BuildItemKey {
  readonly forge: string;
  readonly repoId: string;
  readonly repo: string;
  readonly issue: number;
}

/** Who put the row in a manual order, and where. A position is a positive integer. */
export interface BuildOrder {
  readonly kind: BuildOrderKind;
  /** Set only when `kind` is `position`. */
  readonly position: number | null;
  readonly by: string;
  readonly at: Date;
}

/** The last failure, and how many times it has happened in a row. */
export interface BuildFailure {
  readonly reason: string;
  readonly run: number;
}

/** A saved build: the commit, the digest of the plan, and the base commit. */
export interface BuildResult {
  readonly commit: string;
  readonly planDigest: string;
  readonly base: string;
}

/** One use of an agent's turn, for rotation. */
export interface PlanTurnUse {
  readonly of: string;
  readonly at: Date;
}

/** What a build came to. `summary`, `leftOut` and `tests` are words of the agent: data, only ever quoted. */
export interface BuildResultFacts {
  readonly summary: string;
  readonly leftOut: readonly string[];
  readonly tests: readonly { readonly file: string; readonly name: string }[];
  readonly proof: { readonly outcome: string; readonly reason: string } | null;
  readonly holds: readonly { readonly kind: string; readonly text: string }[];
  readonly rules: readonly string[];
  /** The agents that wrote the change. */
  readonly builders?: readonly string[];
}

export interface BuildItem extends BuildItemKey {
  /** Current position in the repository's issue line; null outside the line. */
  readonly place: number | null;
  readonly state: BuildItemState;
  readonly reason: string | null;
  readonly optedBy: string | null;
  readonly optedAt: Date | null;
  readonly textHash: string | null;
  readonly textHashAt: Date | null;
  readonly plan: JsonValue | null;
  /** How many plans this issue has had, over all rounds. It is also the number of the newest one. */
  readonly planNumber: number;
  readonly planDigest: string | null;
  readonly planBase: string | null;
  readonly ruling: JsonValue | null;
  readonly acceptedCommentId: string | null;
  readonly acceptedTextDigest: string | null;
  readonly parts: readonly BuildPartProgress[];
  readonly unreadWaitAt: Date | null;
  /** Answers of the planner that could not be used in this round. */
  readonly badAnswers: number;
  /** Whose turn the newest question to the planner used, and when it was asked. */
  readonly planTurn: PlanTurnUse | null;
  /** First turns of the builder since the last real end. */
  readonly turnsBegun: number;
  /** Builds whose worker was gone, since the last real end. */
  readonly runsLost: number;
  /** How often a moved base caused a new plan in this round. */
  readonly replans: number;
  readonly buildTurn: PlanTurnUse | null;
  /** The commit the build began on, until it comes to an end. */
  readonly buildBase: string | null;
  /** Since when the host cannot say whether the build is good. */
  readonly uncheckedSince: Date | null;
  /** How often it tried since a turn of the builder last began. */
  readonly uncheckedTries: number;
  readonly pullNumber: number | null;
  readonly branch: string | null;
  readonly marker: string | null;
  readonly attempts: number;
  /** Set together with `part`. The parent is a different issue. */
  readonly parentIssue: number | null;
  readonly part: number | null;
  /** The issue whose merged pull request this row waits for. Not itself. */
  readonly waitsFor: number | null;
  readonly order: BuildOrder | null;
  readonly held: string | null;
  readonly failure: BuildFailure | null;
  readonly completion: BuildCompletion | null;
  readonly pullState: BuildPullState | null;
  readonly result: BuildResult | null;
  readonly resultAt: Date | null;
  readonly resultFacts: BuildResultFacts | null;
  /** When a finished build started waiting for a free place. Not tied to a state. */
  readonly placeWaitAt: Date | null;
  readonly round: number;
  readonly pullHistory: readonly number[];
  readonly questionCommentId: string | null;
  readonly questionAt: Date | null;
  readonly notices: readonly { readonly reason: string; readonly round: number }[];
  readonly nextTryAt: Date | null;
  readonly issueState: "open" | "closed" | null;
  readonly issueReadAt: Date | null;
  /** Starts at 0. Every successful change adds one. Callers do not set it. */
  readonly revision: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Durable split cursor; all entries exist before the first child is created. */
export interface BuildPartProgress {
  readonly number: number;
  /** The round of the parent that asked for this part. */
  readonly round: number;
  readonly issue: number | null;
  readonly created: boolean;
  readonly linked: boolean;
  readonly done: boolean;
}

/** Fields of a new row. Omitted fields are stored as null, except `attempts` (zero) and `revision` (zero). */
export interface BuildItemInsert extends BuildItemKey {
  readonly state: BuildItemState;
  readonly reason?: string | null;
  readonly optedBy?: string | null;
  readonly optedAt?: Date | null;
  readonly textHash?: string | null;
  readonly textHashAt?: Date | null;
  readonly plan?: JsonValue | null;
  readonly planNumber?: number;
  readonly planDigest?: string | null;
  readonly planBase?: string | null;
  readonly ruling?: JsonValue | null;
  readonly acceptedCommentId?: string | null;
  readonly acceptedTextDigest?: string | null;
  readonly parts?: readonly BuildPartProgress[];
  readonly unreadWaitAt?: Date | null;
  readonly pullNumber?: number | null;
  readonly branch?: string | null;
  readonly marker?: string | null;
  readonly attempts?: number;
  readonly turnsBegun?: number;
  readonly runsLost?: number;
  readonly replans?: number;
  readonly buildTurn?: PlanTurnUse | null;
  readonly buildBase?: string | null;
  readonly uncheckedSince?: Date | null;
  readonly uncheckedTries?: number;
  readonly parentIssue?: number | null;
  readonly part?: number | null;
  readonly waitsFor?: number | null;
  readonly order?: BuildOrder | null;
  readonly held?: string | null;
  readonly failure?: BuildFailure | null;
  readonly completion?: BuildCompletion | null;
  readonly pullState?: BuildPullState | null;
  readonly result?: BuildResult | null;
  readonly resultAt?: Date | null;
  readonly resultFacts?: BuildResultFacts | null;
  readonly placeWaitAt?: Date | null;
  readonly round?: number;
  readonly pullHistory?: readonly number[];
  readonly questionCommentId?: string | null;
  readonly questionAt?: Date | null;
  readonly notices?: readonly { readonly reason: string; readonly round: number }[];
  readonly nextTryAt?: Date | null;
  readonly issueState?: "open" | "closed" | null;
  readonly issueReadAt?: Date | null;
}

/**
 * A compare-and-set patch. An omitted field stays. Null clears it.
 * `asPart`, `order`, `failure` and `result` are written whole, so one field
 * cannot land without the others that make it valid.
 */
export interface BuildItemPatch {
  readonly reason?: string | null;
  readonly optedBy?: string | null;
  readonly optedAt?: Date | null;
  readonly textHash?: string | null;
  readonly textHashAt?: Date | null;
  readonly plan?: JsonValue | null;
  readonly planNumber?: number;
  readonly planDigest?: string | null;
  readonly planBase?: string | null;
  readonly ruling?: JsonValue | null;
  readonly acceptedCommentId?: string | null;
  readonly acceptedTextDigest?: string | null;
  readonly parts?: readonly BuildPartProgress[];
  readonly badAnswers?: number;
  readonly planTurn?: PlanTurnUse | null;
  readonly turnsBegun?: number;
  readonly runsLost?: number;
  readonly replans?: number;
  readonly buildTurn?: PlanTurnUse | null;
  readonly buildBase?: string | null;
  readonly uncheckedSince?: Date | null;
  readonly uncheckedTries?: number;
  readonly unreadWaitAt?: Date | null;
  readonly pullNumber?: number | null;
  readonly branch?: string | null;
  readonly marker?: string | null;
  readonly attempts?: number;
  readonly asPart?: { readonly parentIssue: number; readonly part: number } | null;
  readonly waitsFor?: number | null;
  readonly order?: BuildOrder | null;
  readonly held?: string | null;
  readonly failure?: BuildFailure | null;
  readonly completion?: BuildCompletion | null;
  readonly pullState?: BuildPullState | null;
  readonly result?: { readonly saved: BuildResult; readonly at: Date } | null;
  readonly resultFacts?: BuildResultFacts | null;
  readonly placeWaitAt?: Date | null;
  readonly round?: number;
  readonly pullHistory?: readonly number[];
  readonly questionCommentId?: string | null;
  readonly questionAt?: Date | null;
  readonly notices?: readonly { readonly reason: string; readonly round: number }[];
  readonly nextTryAt?: Date | null;
  readonly issueState?: "open" | "closed" | null;
  readonly issueReadAt?: Date | null;
}

/**
 * Start a fresh opt-in round while preserving prior pull request numbers. The
 * number of plans keeps rising, so an approval written for an earlier round
 * never names a plan of this one. The parts of earlier rounds stay in the
 * list, so their issues are never created again; new parts continue the count.
 */
export function nextBuildRound(
  current: Pick<BuildItem, "round" | "pullNumber" | "pullHistory">,
): BuildItemPatch {
  if (!Number.isSafeInteger(current.round) || current.round < 1 || current.round >= MAX_INT) {
    throw new TypeError("build item: round cannot be advanced");
  }
  const history =
    current.pullNumber === null
      ? [...current.pullHistory]
      : [...current.pullHistory, current.pullNumber];
  return {
    round: current.round + 1,
    pullHistory: history.slice(-100),
    pullNumber: null,
    attempts: 0,
    turnsBegun: 0,
    runsLost: 0,
    replans: 0,
    buildTurn: null,
    buildBase: null,
    uncheckedSince: null,
    uncheckedTries: 0,
    failure: null,
    plan: null,
    planDigest: null,
    planBase: null,
    ruling: null,
    acceptedCommentId: null,
    acceptedTextDigest: null,
    unreadWaitAt: null,
    badAnswers: 0,
    result: null,
    resultFacts: null,
    pullState: null,
    reason: null,
    branch: null,
    marker: null,
    completion: null,
    placeWaitAt: null,
    questionCommentId: null,
    questionAt: null,
    nextTryAt: null,
  };
}

/** The row a write would store, apart from its key, revision and timestamps. */
export interface BuildItemWrite {
  readonly state: BuildItemState;
  readonly reason: string | null;
  readonly optedBy: string | null;
  readonly optedAt: Date | null;
  readonly textHash: string | null;
  readonly textHashAt: Date | null;
  readonly plan: JsonValue | null;
  /** How many plans this issue has had, over all rounds. It is also the number of the newest one. */
  readonly planNumber: number;
  readonly planDigest: string | null;
  readonly planBase: string | null;
  readonly ruling: JsonValue | null;
  readonly acceptedCommentId: string | null;
  readonly acceptedTextDigest: string | null;
  readonly parts: readonly BuildPartProgress[];
  readonly unreadWaitAt: Date | null;
  /** Answers of the planner that could not be used in this round. */
  readonly badAnswers: number;
  /** Whose turn the newest question to the planner used, and when it was asked. */
  readonly planTurn: PlanTurnUse | null;
  readonly turnsBegun: number;
  readonly runsLost: number;
  readonly replans: number;
  readonly buildTurn: PlanTurnUse | null;
  /** The commit the build began on, until it comes to an end. */
  readonly buildBase: string | null;
  /** Since when the host cannot say whether the build is good. */
  readonly uncheckedSince: Date | null;
  /** How often it tried since a turn of the builder last began. */
  readonly uncheckedTries: number;
  readonly pullNumber: number | null;
  readonly branch: string | null;
  readonly marker: string | null;
  readonly attempts: number;
  readonly parentIssue: number | null;
  readonly part: number | null;
  readonly waitsFor: number | null;
  readonly order: BuildOrder | null;
  readonly held: string | null;
  readonly failure: BuildFailure | null;
  readonly completion: BuildCompletion | null;
  readonly pullState: BuildPullState | null;
  readonly result: BuildResult | null;
  readonly resultAt: Date | null;
  readonly resultFacts: BuildResultFacts | null;
  readonly placeWaitAt: Date | null;
  readonly round: number;
  readonly pullHistory: readonly number[];
  readonly questionCommentId: string | null;
  readonly questionAt: Date | null;
  readonly notices: readonly { readonly reason: string; readonly round: number }[];
  readonly nextTryAt: Date | null;
  readonly issueState: "open" | "closed" | null;
  readonly issueReadAt: Date | null;
}

export interface BuildRepo {
  readonly forge: string;
  readonly repoId: string;
  readonly repo: string;
}

export interface BuildItemStore {
  get(key: BuildItemKey): Promise<BuildItem | null>;
  /** Distinguishes the issue key from the unique parent/part key. */
  insert(row: BuildItemInsert): Promise<BuildItemInsertResult>;
  /**
   * Writes only when the row is still `from` at `revision`. False when
   * another worker won, the row is absent, or `to` is `planning` or `building`
   * and another issue of the repository holds that slot. Read the row again to tell them
   * apart: a row still at `from` and `revision` waits for the slot, and any
   * other one has moved on, so the answer is dropped. The same state is allowed, so
   * an order can change without a state change. An invalid row throws
   * `TypeError` and is not a lost race. The revision becomes one greater.
   */
  compareAndSet(
    key: BuildItemKey,
    from: BuildItemState,
    revision: number,
    to: BuildItemState,
    patch?: BuildItemPatch,
  ): Promise<boolean>;
  /** The parts of one parent, in part order. An unknown parent is an empty list. */
  parts(repo: BuildRepo, parent: number): Promise<readonly BuildItem[]>;
  /** Every issue row in the immutable repository, in issue order. */
  list(repo: BuildRepo): Promise<readonly BuildItem[]>;
  /** Sets all places for one repository in one write without changing row revisions. */
  savePlaces(repo: BuildRepo, places: ReadonlyMap<number, number>): Promise<void>;
  /** Every row of a code host whose pull request is being opened or is open, in all repositories. */
  begun(forge: string): Promise<readonly BuildItem[]>;
  /** Rows on this forge that name a pull request number; callers verify repository ids. */
  byPullNumber(forge: string, number: number): Promise<readonly BuildItem[]>;
}

export type BuildItemInsertResult =
  | { readonly outcome: "inserted" }
  | { readonly outcome: "issue-exists" }
  | { readonly outcome: "part-exists"; readonly issue: number };

/** SHA-256 of the title and body. CRLF and a bare CR become LF first. Comments are not part of it. */
export function hashIssueText(title: string, body: string): string {
  return createHash("sha256")
    .update(unixLines(title), "utf8")
    .update("\0")
    .update(unixLines(body), "utf8")
    .digest("hex");
}

/** Convert CRLF and lone CR to the same LF form before a text digest. */
export function unixLines(text: string): string {
  return text.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

/** Who last edited, when the caller already knows the person is a maintainer or not. Null is unread. */
export type OptInEditor = "maintainer" | "other";

/**
 * Whether the opt-in still covers the text. `unknown` does not stand.
 * `stands` carries the digest to store: the one that matched, or the digest
 * now when every edit at or after the label was by a maintainer, or when the
 * text has not changed since the label. The caller writes that digest back.
 */
export type OptInStanding =
  | { readonly outcome: "stands"; readonly digest: string }
  | { readonly outcome: "needs-label" }
  | { readonly outcome: "unknown" };

/** One edit of the title or the body. A null editor or time was not read. */
export interface TextEdit {
  readonly editor: OptInEditor | null;
  readonly at: Date | null;
}

/**
 * Edits of one side of the text. `complete` is false when an older page was
 * not read. For the body that page is newest-first, so an unfinished page
 * still covers the label when its oldest edit is in an earlier second.
 * Title renames are not newest-first: pass `complete: false` unless every
 * rename was read.
 */
export interface TextHistory {
  readonly edits: readonly TextEdit[];
  readonly complete: boolean;
  /** Issue's own lastEditedAt, used to validate the newest edit. */
  readonly lastEditedAt?: Date | null;
}

export function optInStands(input: {
  /** Body edits. Null when the page was not read. */
  readonly body: TextHistory | null;
  /** Every title rename. Null when the timeline was not read to the end. */
  readonly title: TextHistory | null;
  readonly labelAt: Date | null;
  readonly stored: string | null;
  /** Time at which `stored` was approved; a newer label replaces it. */
  readonly storedAt?: Date | null;
  readonly now: string | null;
}): OptInStanding {
  const unknown: OptInStanding = { outcome: "unknown" };
  const now = input.now;
  if (now === null || !HASH.test(now)) return unknown;
  const labelAt = instant(input.labelAt);
  if (labelAt === null) return unknown;
  if (input.stored !== null && !HASH.test(input.stored)) return unknown;
  if (input.stored === now) return { outcome: "stands", digest: now };
  const storedAt = instant(input.storedAt ?? null);
  if (storedAt !== null && labelAt > storedAt) input = { ...input, stored: null };
  if (input.body === null || input.title === null) return unknown;
  const label = unixSecond(labelAt);
  if (!bodyCovers(input.body, label) || !input.title.complete) return unknown;
  return editsSince(input.body.edits, input.title.edits, label, input.stored, now);
}

/**
 * An unfinished page covers the label only when its newest edit is the issue's
 * last edit and its oldest edit reaches before the label. No ordering is assumed.
 */
function bodyCovers(history: TextHistory, label: number): boolean {
  if (history.complete) return true;
  const lastEdited = instant(history.lastEditedAt ?? null);
  if (lastEdited === null) return false;
  let oldest: number | null = null;
  let newest: number | null = null;
  for (const edit of history.edits) {
    const at = instant(edit.at);
    if (at === null) return false;
    const second = unixSecond(at);
    if (oldest === null || second < oldest) oldest = second;
    if (newest === null || second > newest) newest = second;
  }
  return oldest !== null && oldest < label && newest === unixSecond(lastEdited);
}

/** An edit in the label's own second counts as after it. One other editor needs a new label. */
function editsSince(
  body: readonly TextEdit[],
  title: readonly TextEdit[],
  label: number,
  stored: string | null,
  now: string,
): OptInStanding {
  let maintainer = false;
  let other = false;
  let unreadable = false;
  for (const edit of [...body, ...title]) {
    const at = instant(edit.at);
    if (at === null) {
      unreadable = true;
      continue;
    }
    if (unixSecond(at) < label) continue;
    if (edit.editor === "other") other = true;
    else if (edit.editor === "maintainer") maintainer = true;
    else unreadable = true;
  }
  if (other) return { outcome: "needs-label" };
  if (unreadable) return { outcome: "unknown" };
  if (maintainer || stored === null) return { outcome: "stands", digest: now };
  return { outcome: "unknown" };
}

function unixSecond(ms: number): number {
  return Math.floor(ms / 1000);
}

/** A build row that might be opening or holding an open pull request. */
export interface OpenPullRow {
  readonly state: BuildItemState;
  readonly pullNumber: number | null;
}

/** `known: false` is an unreadable host list. It is not zero. */
export type OpenPullCount =
  { readonly known: true; readonly value: number } | { readonly known: false };

/**
 * Open pull requests by Hail: the host's list, plus every own row in
 * `opening` or `open` whose pull request is missing from that list. A row
 * that does not have a number yet counts on its own, including two such rows.
 * `listed` null means the list could not be read. One number that is not a
 * positive integer makes the whole count unknown.
 */
export function countOpenByHail(
  listed: readonly number[] | null,
  rows: readonly OpenPullRow[],
): OpenPullCount {
  if (listed === null) return { known: false };
  const seen = new Set<number>();
  for (const number of listed) {
    if (!positiveInt(number)) return { known: false };
    seen.add(number);
  }
  let unnumbered = 0;
  for (const row of rows) {
    if (row.state !== "opening" && row.state !== "open") continue;
    if (row.pullNumber === null) {
      unnumbered += 1;
      continue;
    }
    if (!positiveInt(row.pullNumber)) return { known: false };
    seen.add(row.pullNumber);
  }
  return { known: true, value: seen.size + unnumbered };
}

/**
 * True when the row is finished and strictly older than `keepDays`.
 * The same cut as the retention rule (`updated_at < cutoff`). A part stays
 * while its parent is not finished: the parts behind it still ask for it. A
 * parent stays until the rows of its parts are gone.
 */
export function mayDeleteBuildItem(
  row: {
    readonly state: string;
    readonly updatedAt: Date;
    readonly issueState?: "open" | "closed" | null;
    readonly parentIssue?: number | null;
    /** A part of this issue still has a row. Parts go first. */
    readonly hasPartRows?: boolean;
    /** For a part: its parent's row, null when that row is gone. Left out counts as unknown. */
    readonly parent?: {
      readonly state: string;
      readonly issueState: "open" | "closed" | null;
    } | null;
  },
  now: Date,
  keepDays: number,
): boolean {
  if (!(BUILD_ITEM_DELETABLE as readonly string[]).includes(row.state)) return false;
  const finished = (state: string): boolean =>
    (BUILD_ITEM_DELETABLE as readonly string[]).includes(state);
  if (row.issueState !== "closed" || row.hasPartRows === true) return false;
  if (row.parentIssue !== undefined && row.parentIssue !== null && row.parent !== null) {
    if (row.parent === undefined) return false;
    if (!finished(row.parent.state) || row.parent.issueState !== "closed") return false;
  }
  return row.updatedAt.getTime() < now.getTime() - keepDays * DAY_MS;
}

export function assertBuildRepo(forge: string, repoId: string, repo: string): void {
  if (
    !isValidForgeId(forge) ||
    typeof repoId !== "string" ||
    repoId.trim() === "" ||
    !isValidRepoSlug(repo)
  ) {
    throw new TypeError("build item: forge id, repository id or repository slug is not valid");
  }
}

export function assertBuildKey(key: BuildItemKey): void {
  assertBuildRepo(key.forge, key.repoId, key.repo);
  checkIssueNumber(key.issue, "issue number");
}

export function assertBuildState(value: string): BuildItemState {
  if (!(BUILD_ITEM_STATES as readonly string[]).includes(value)) {
    throw new TypeError("build item: unknown state");
  }
  return value as BuildItemState;
}

export function assertRevision(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_INT) {
    throw new TypeError("build item: revision must be a non-negative integer");
  }
}

function positiveInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_INT;
}

function checkIssueNumber(value: number, name: string): void {
  if (!positiveInt(value)) throw new TypeError(`build item: ${name} must be a positive integer`);
}

function optionalIssue(value: number | null, name: string): void {
  if (value !== null) checkIssueNumber(value, name);
}

function isJson(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJson);
  if (typeof value !== "object") return false;
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value).every(isJson);
}

function checkReason(value: string | null, name: string): void {
  if (value !== null && !CODE.test(value)) {
    throw new TypeError(`build item: ${name} must be a short code`);
  }
}

function checkAccount(value: string | null, name: string): void {
  if (value !== null && (value.length < 1 || value.length > 64 || /\s/u.test(value))) {
    throw new TypeError(`build item: ${name} must be an account id`);
  }
}

function checkTime(value: Date | null, name: string): void {
  if (value !== null && (!(value instanceof Date) || Number.isNaN(value.getTime()))) {
    throw new TypeError(`build item: ${name} must be a time`);
  }
}

function instant(value: Date | null): number | null {
  if (!(value instanceof Date)) return null;
  const time = value.getTime();
  return Number.isNaN(time) ? null : time;
}

function checkHash(value: string | null): void {
  if (value !== null && !HASH.test(value)) {
    throw new TypeError("build item: text hash must be 64 lower-case hex characters");
  }
}

function checkPlan(value: JsonValue | null): void {
  if (value !== null && (!isJson(value) || JSON.stringify(value).length > MAX_PLAN)) {
    throw new TypeError("build item: plan must be JSON of at most 65536 characters");
  }
  JSON.stringify(value, (key, part: unknown) => {
    for (const text of [key, part]) {
      if (typeof text === "string" && storable(text) !== text)
        throw new TypeError("build item: plan holds a character that cannot be stored");
    }
    return part;
  });
}

function checkPull(value: number | null): void {
  optionalIssue(value, "pull number");
}

function checkText(value: string | null, name: string): void {
  if (value !== null && (value.length < 1 || value.length > 200 || value.trim() === "")) {
    throw new TypeError(`build item: ${name} must be 1 to 200 characters`);
  }
}

function checkAttempts(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 1000) {
    throw new TypeError("build item: attempts must be an integer from 0 to 1000");
  }
}

function checkOrder(order: BuildOrder | null): void {
  if (order === null) return;
  if (!(BUILD_ORDER_KINDS as readonly string[]).includes(order.kind)) {
    throw new TypeError("build item: unknown order");
  }
  checkAccount(order.by, "ordered-by");
  if (order.by.trim() === "") throw new TypeError("build item: ordered-by must be an account id");
  checkTime(order.at, "ordered-at");
  if (order.kind === "position") {
    if (order.position === null || !positiveInt(order.position)) {
      throw new TypeError("build item: a position must be a positive integer");
    }
    return;
  }
  if (order.position !== null) {
    throw new TypeError("build item: only a position order has a position");
  }
}

function checkFailure(failure: BuildFailure | null): void {
  if (failure === null) return;
  checkReason(failure.reason, "failure");
  if (!Number.isSafeInteger(failure.run) || failure.run < 1 || failure.run > 1000) {
    throw new TypeError("build item: a failure run must be an integer from 1 to 1000");
  }
}

function checkCompletion(value: BuildCompletion | null): void {
  if (value !== null && !(BUILD_COMPLETIONS as readonly string[]).includes(value)) {
    throw new TypeError("build item: completion must be full, partial, or none");
  }
}

function checkPullState(value: BuildPullState | null): void {
  if (value !== null && !(BUILD_PULL_STATES as readonly string[]).includes(value)) {
    throw new TypeError("build item: pull state must be open, closed, merged, or none");
  }
}

function checkSaved(result: BuildResult | null, at: Date | null): void {
  if ((result === null) !== (at === null)) {
    throw new TypeError("build item: a result needs its time");
  }
  if (result === null) return;
  checkTime(at, "result time");
  if (!isFullCommitId(result.commit) || !isFullCommitId(result.base)) {
    throw new TypeError("build item: a result names two full commit ids");
  }
  if (!HASH.test(result.planDigest)) {
    throw new TypeError("build item: a plan digest must be 64 lower-case hex characters");
  }
}

function checkPartLink(parent: number | null, part: number | null, issue: number): void {
  if (parent === null && part === null) return;
  if (parent === null || part === null) {
    throw new TypeError("build item: a part needs a parent issue and a part number");
  }
  checkIssueNumber(parent, "parent issue");
  checkIssueNumber(part, "part");
  if (parent === issue) throw new TypeError("build item: a part cannot be its own parent");
}

function checkWaits(value: number | null, issue: number): void {
  optionalIssue(value, "waits-for");
  if (value !== null && value === issue) {
    throw new TypeError("build item: a row cannot wait for itself");
  }
}

function assertWrite(issue: number, write: BuildItemWrite): BuildItemWrite {
  assertBuildState(write.state);
  checkReason(write.reason, "reason");
  checkAccount(write.optedBy, "opted-by");
  checkTime(write.optedAt, "opted-at");
  checkHash(write.textHash);
  checkTime(write.textHashAt, "text hash time");
  checkPlan(write.plan);
  checkPlanningMemory(write);
  checkBuildMemory(write);
  checkPull(write.pullNumber);
  checkText(write.branch, "branch");
  checkText(write.marker, "marker");
  checkAttempts(write.attempts);
  checkPartLink(write.parentIssue, write.part, issue);
  checkWaits(write.waitsFor, issue);
  checkOrder(write.order);
  checkReason(write.held, "held");
  checkFailure(write.failure);
  checkCompletion(write.completion);
  checkPullState(write.pullState);
  checkSaved(write.result, write.resultAt);
  checkTime(write.placeWaitAt, "place-wait time");
  if (!Number.isSafeInteger(write.round) || write.round < 1 || write.round > MAX_INT) {
    throw new TypeError("build item: round must be a positive integer");
  }
  if (write.pullHistory.length > 100 || write.pullHistory.some((number) => !positiveInt(number))) {
    throw new TypeError("build item: pull history must contain at most 100 positive numbers");
  }
  if (write.questionCommentId !== null && !/^[1-9][0-9]{0,19}$/u.test(write.questionCommentId)) {
    throw new TypeError("build item: question comment id is invalid");
  }
  checkTime(write.questionAt, "question time");
  if ((write.questionCommentId === null) !== (write.questionAt === null)) {
    throw new TypeError("build item: question comment and time must be stored together");
  }
  if (
    write.notices.length > 100 ||
    write.notices.some((notice) => !CODE.test(notice.reason) || !positiveInt(notice.round))
  ) {
    throw new TypeError(
      "build item: notices must contain at most 100 valid reason and round pairs",
    );
  }
  checkTime(write.nextTryAt, "next try time");
  if (write.issueState !== null && write.issueState !== "open" && write.issueState !== "closed") {
    throw new TypeError("build item: issue state must be open, closed, or unknown");
  }
  checkTime(write.issueReadAt, "issue read time");
  if ((write.issueState === null) !== (write.issueReadAt === null)) {
    throw new TypeError("build item: issue state and read time must be stored together");
  }
  if (write.state === "opening" && (write.branch === null || write.marker === null)) {
    throw new TypeError("build item: an opening row needs a branch and a marker");
  }
  return write;
}

/** An explicit clear cannot be the branch or marker of an opening row. */
export function assertOpeningPatch(to: BuildItemState, patch: BuildItemPatch): void {
  if (to === "opening" && (patch.branch === null || patch.marker === null)) {
    throw new TypeError("build item: an opening row needs a branch and a marker");
  }
}

/** Throws when a patch field is malformed, before anyone looks at the row. */
export function assertBuildPatch(patch: BuildItemPatch): void {
  if (patch.reason !== undefined) checkReason(patch.reason, "reason");
  if (patch.optedBy !== undefined) checkAccount(patch.optedBy, "opted-by");
  if (patch.optedAt !== undefined) checkTime(patch.optedAt, "opted-at");
  if (patch.textHash !== undefined) checkHash(patch.textHash);
  if (patch.textHashAt !== undefined) checkTime(patch.textHashAt, "text hash time");
  if (patch.plan !== undefined) checkPlan(patch.plan);
  if (patch.planNumber !== undefined && patch.planNumber !== 0 && !positiveInt(patch.planNumber)) {
    throw new TypeError("build item: plan number must be zero or more");
  }
  if (patch.planDigest !== undefined && patch.planDigest !== null && !HASH.test(patch.planDigest)) {
    throw new TypeError("build item: plan digest must be 64 lower-case hex characters");
  }
  if (patch.planBase !== undefined && patch.planBase !== null && !isFullCommitId(patch.planBase)) {
    throw new TypeError("build item: plan base must be a full commit id");
  }
  if (patch.ruling !== undefined) checkPlan(patch.ruling);
  if (
    patch.acceptedCommentId !== undefined &&
    patch.acceptedCommentId !== null &&
    !/^[1-9][0-9]{0,19}$/u.test(patch.acceptedCommentId)
  ) {
    throw new TypeError("build item: accepted comment id is invalid");
  }
  if (
    patch.acceptedTextDigest !== undefined &&
    patch.acceptedTextDigest !== null &&
    !HASH.test(patch.acceptedTextDigest)
  ) {
    throw new TypeError("build item: accepted text digest is invalid");
  }
  if (patch.parts !== undefined) checkParts(patch.parts);
  if (patch.unreadWaitAt !== undefined) checkTime(patch.unreadWaitAt, "unread wait time");
  checkPlannerMemory(patch.badAnswers ?? 0, patch.planTurn ?? null);
  for (const [name, value] of [
    ["turns begun", patch.turnsBegun],
    ["runs lost", patch.runsLost],
    ["replans", patch.replans],
    ["unchecked tries", patch.uncheckedTries],
  ] as const) {
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > 1000))
      throw new TypeError(`build item: ${name} must be an integer from 0 to 1000`);
  }
  if (patch.buildTurn !== undefined) {
    checkText(patch.buildTurn?.of ?? null, "build turn");
    checkTime(patch.buildTurn?.at ?? null, "build turn time");
  }
  if (patch.uncheckedSince !== undefined) checkTime(patch.uncheckedSince, "unchecked time");
  if (typeof patch.buildBase === "string" && !isFullCommitId(patch.buildBase))
    throw new TypeError("build item: build base must be a full commit id");
  if (patch.resultFacts !== undefined && patch.resultFacts !== null)
    checkResultFacts(patch.resultFacts);
  if (patch.pullNumber !== undefined) checkPull(patch.pullNumber);
  if (patch.branch !== undefined) checkText(patch.branch, "branch");
  if (patch.marker !== undefined) checkText(patch.marker, "marker");
  if (patch.attempts !== undefined) checkAttempts(patch.attempts);
  if (patch.asPart !== undefined && patch.asPart !== null) {
    checkIssueNumber(patch.asPart.parentIssue, "parent issue");
    checkIssueNumber(patch.asPart.part, "part");
  }
  if (patch.waitsFor !== undefined) optionalIssue(patch.waitsFor, "waits-for");
  if (patch.order !== undefined) checkOrder(patch.order);
  if (patch.held !== undefined) checkReason(patch.held, "held");
  if (patch.failure !== undefined) checkFailure(patch.failure);
  if (patch.completion !== undefined) checkCompletion(patch.completion);
  if (patch.pullState !== undefined) checkPullState(patch.pullState);
  if (patch.result !== undefined) {
    checkSaved(patch.result === null ? null : patch.result.saved, patch.result?.at ?? null);
  }
  if (patch.placeWaitAt !== undefined) checkTime(patch.placeWaitAt, "place-wait time");
  if (
    patch.round !== undefined &&
    (!Number.isSafeInteger(patch.round) || patch.round < 1 || patch.round > MAX_INT)
  ) {
    throw new TypeError("build item: round must be a positive integer");
  }
  if (
    patch.pullHistory !== undefined &&
    (patch.pullHistory.length > 100 || patch.pullHistory.some((number) => !positiveInt(number)))
  ) {
    throw new TypeError("build item: pull history must contain at most 100 positive numbers");
  }
  if (
    patch.questionCommentId !== undefined &&
    patch.questionCommentId !== null &&
    !/^[1-9][0-9]{0,19}$/u.test(patch.questionCommentId)
  ) {
    throw new TypeError("build item: question comment id is invalid");
  }
  if (patch.questionAt !== undefined) checkTime(patch.questionAt, "question time");
  if (
    patch.notices !== undefined &&
    (patch.notices.length > 100 ||
      patch.notices.some((notice) => !CODE.test(notice.reason) || !positiveInt(notice.round)))
  ) {
    throw new TypeError(
      "build item: notices must contain at most 100 valid reason and round pairs",
    );
  }
  if (patch.nextTryAt !== undefined) checkTime(patch.nextTryAt, "next try time");
  if (
    patch.issueState !== undefined &&
    patch.issueState !== null &&
    patch.issueState !== "open" &&
    patch.issueState !== "closed"
  ) {
    throw new TypeError("build item: issue state must be open, closed, or unknown");
  }
  if (patch.issueReadAt !== undefined) checkTime(patch.issueReadAt, "issue read time");
}

/** Half of what the column takes: as `jsonb` text, every separator gets a space. */
export const MAX_RESULT_FACTS_BYTES = 32_768;

function checkResultFacts(value: BuildResultFacts): void {
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_RESULT_FACTS_BYTES)
    throw new TypeError("build item: result facts are too large");
}

/** This list prevents a second issue after a crash, so progress that cannot be is refused. */
function checkParts(parts: readonly BuildPartProgress[]): void {
  const issues = parts.flatMap((part) => (part.issue === null ? [] : [part.issue]));
  if (
    parts.length > 100 ||
    new Set(issues).size !== issues.length ||
    parts.some(
      (part, index) =>
        part.number !== index + 1 ||
        !positiveInt(part.round) ||
        part.round < (parts[index - 1]?.round ?? 1) ||
        (part.issue !== null && !positiveInt(part.issue)) ||
        part.created !== (part.issue !== null) ||
        ((part.linked || part.done) && !part.created),
    )
  )
    throw new TypeError("build item: split progress is invalid");
}

function checkPlanningMemory(write: BuildItemWrite): void {
  if (write.planNumber !== 0 && !positiveInt(write.planNumber))
    throw new TypeError("build item: plan number must be zero or more");
  if (write.planDigest !== null && !HASH.test(write.planDigest))
    throw new TypeError("build item: plan digest is invalid");
  if (write.planBase !== null && !isFullCommitId(write.planBase))
    throw new TypeError("build item: plan base is invalid");
  if ((write.acceptedCommentId === null) !== (write.acceptedTextDigest === null))
    throw new TypeError("build item: accepted comment and digest must be stored together");
  if (write.acceptedCommentId !== null && !/^[1-9][0-9]{0,19}$/u.test(write.acceptedCommentId))
    throw new TypeError("build item: accepted comment id is invalid");
  if (write.acceptedTextDigest !== null && !HASH.test(write.acceptedTextDigest))
    throw new TypeError("build item: accepted text digest is invalid");
  checkPlan(write.ruling);
  checkParts(write.parts);
  checkTime(write.unreadWaitAt, "unread wait time");
  checkPlannerMemory(write.badAnswers, write.planTurn);
}

function checkPlannerMemory(badAnswers: number, turn: PlanTurnUse | null): void {
  if (!Number.isSafeInteger(badAnswers) || badAnswers < 0 || badAnswers > 1000)
    throw new TypeError("build item: bad answers must be an integer from 0 to 1000");
  checkText(turn?.of ?? null, "plan turn");
  checkTime(turn?.at ?? null, "plan turn time");
}

function checkBuildMemory(write: BuildItemWrite): void {
  for (const [name, value] of [
    ["turns begun", write.turnsBegun],
    ["runs lost", write.runsLost],
    ["replans", write.replans],
    ["unchecked tries", write.uncheckedTries],
  ] as const) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 1000)
      throw new TypeError(`build item: ${name} must be an integer from 0 to 1000`);
  }
  checkText(write.buildTurn?.of ?? null, "build turn");
  checkTime(write.buildTurn?.at ?? null, "build turn time");
  checkTime(write.uncheckedSince, "unchecked time");
  if (write.buildBase !== null && !isFullCommitId(write.buildBase))
    throw new TypeError("build item: build base must be a full commit id");
  if (write.resultFacts !== null) checkResultFacts(write.resultFacts);
}

export function normaliseInsert(row: BuildItemInsert): BuildItemWrite {
  assertBuildKey(row);
  if (row.state === "planning") {
    throw new TypeError(
      "build item: a new row cannot hold the planning slot; insert, then move it",
    );
  }
  return assertWrite(row.issue, {
    state: row.state,
    reason: row.reason ?? null,
    optedBy: row.optedBy ?? null,
    optedAt: row.optedAt ?? null,
    textHash: row.textHash ?? null,
    textHashAt: row.textHashAt ?? null,
    plan: row.plan ?? null,
    planNumber: row.planNumber ?? 0,
    planDigest: row.planDigest ?? null,
    planBase: row.planBase ?? null,
    ruling: row.ruling ?? null,
    acceptedCommentId: row.acceptedCommentId ?? null,
    acceptedTextDigest: row.acceptedTextDigest ?? null,
    parts: row.parts ?? [],
    unreadWaitAt: row.unreadWaitAt ?? null,
    badAnswers: 0,
    planTurn: null,
    turnsBegun: row.turnsBegun ?? 0,
    runsLost: row.runsLost ?? 0,
    replans: row.replans ?? 0,
    buildTurn: row.buildTurn ?? null,
    buildBase: row.buildBase ?? null,
    uncheckedSince: row.uncheckedSince ?? null,
    uncheckedTries: row.uncheckedTries ?? 0,
    pullNumber: row.pullNumber ?? null,
    branch: row.branch ?? null,
    marker: row.marker ?? null,
    attempts: row.attempts ?? 0,
    parentIssue: row.parentIssue ?? null,
    part: row.part ?? null,
    waitsFor: row.waitsFor ?? null,
    order: row.order ?? null,
    held: row.held ?? null,
    failure: row.failure ?? null,
    completion: row.completion ?? null,
    pullState: row.pullState ?? null,
    result: row.result ?? null,
    resultAt: row.resultAt ?? null,
    resultFacts: row.resultFacts ?? null,
    placeWaitAt: row.placeWaitAt ?? null,
    round: row.round ?? 1,
    pullHistory: row.pullHistory ?? [],
    questionCommentId: row.questionCommentId ?? null,
    questionAt: row.questionAt ?? null,
    notices: row.notices ?? [],
    nextTryAt: row.nextTryAt ?? null,
    issueState: row.issueState ?? null,
    issueReadAt: row.issueReadAt ?? null,
  });
}

function kept<T>(next: T | undefined, previous: T): T {
  return next !== undefined ? next : previous;
}

function partOf(
  current: BuildItem,
  patch: BuildItemPatch,
): { parentIssue: number | null; part: number | null } {
  if (patch.asPart === undefined) return { parentIssue: current.parentIssue, part: current.part };
  if (patch.asPart === null) return { parentIssue: null, part: null };
  return { parentIssue: patch.asPart.parentIssue, part: patch.asPart.part };
}

function savedOf(
  current: BuildItem,
  patch: BuildItemPatch,
): { result: BuildResult | null; resultAt: Date | null } {
  if (patch.result === undefined) return { result: current.result, resultAt: current.resultAt };
  if (patch.result === null) return { result: null, resultAt: null };
  return { result: patch.result.saved, resultAt: patch.result.at };
}

export function normaliseTransition(
  current: BuildItem,
  to: BuildItemState,
  patch: BuildItemPatch,
): BuildItemWrite {
  const part = partOf(current, patch);
  const saved = savedOf(current, patch);
  const planNumber = kept(patch.planNumber, current.planNumber);
  if (planNumber < current.planNumber) {
    throw new TypeError("build item: the number of plans never falls");
  }
  const digest = kept(patch.planDigest, current.planDigest);
  if (digest !== null && digest !== current.planDigest && planNumber === current.planNumber) {
    // Otherwise an approval of the earlier plan would name this one.
    throw new TypeError("build item: a new plan needs a new number in the same write");
  }
  return assertWrite(current.issue, {
    state: to,
    reason: kept(patch.reason, current.reason),
    optedBy: kept(patch.optedBy, current.optedBy),
    optedAt: kept(patch.optedAt, current.optedAt),
    textHash: kept(patch.textHash, current.textHash),
    textHashAt: kept(patch.textHashAt, current.textHashAt),
    plan: kept(patch.plan, current.plan),
    planNumber: kept(patch.planNumber, current.planNumber),
    planDigest: kept(patch.planDigest, current.planDigest),
    planBase: kept(patch.planBase, current.planBase),
    ruling: kept(patch.ruling, current.ruling),
    acceptedCommentId: kept(patch.acceptedCommentId, current.acceptedCommentId),
    acceptedTextDigest: kept(patch.acceptedTextDigest, current.acceptedTextDigest),
    parts: kept(patch.parts, current.parts),
    unreadWaitAt: kept(patch.unreadWaitAt, current.unreadWaitAt),
    badAnswers: kept(patch.badAnswers, current.badAnswers),
    planTurn: kept(patch.planTurn, current.planTurn),
    turnsBegun: kept(patch.turnsBegun, current.turnsBegun),
    runsLost: kept(patch.runsLost, current.runsLost),
    replans: kept(patch.replans, current.replans),
    buildTurn: kept(patch.buildTurn, current.buildTurn),
    buildBase: kept(patch.buildBase, current.buildBase),
    uncheckedSince: kept(patch.uncheckedSince, current.uncheckedSince),
    uncheckedTries: kept(patch.uncheckedTries, current.uncheckedTries),
    pullNumber: kept(patch.pullNumber, current.pullNumber),
    branch: kept(patch.branch, current.branch),
    marker: kept(patch.marker, current.marker),
    attempts: kept(patch.attempts, current.attempts),
    parentIssue: part.parentIssue,
    part: part.part,
    waitsFor: kept(patch.waitsFor, current.waitsFor),
    order: kept(patch.order, current.order),
    held: kept(patch.held, current.held),
    failure: kept(patch.failure, current.failure),
    completion: kept(patch.completion, current.completion),
    pullState: kept(patch.pullState, current.pullState),
    result: saved.result,
    resultAt: saved.resultAt,
    resultFacts: kept(patch.resultFacts, current.resultFacts),
    placeWaitAt: kept(patch.placeWaitAt, current.placeWaitAt),
    round: kept(patch.round, current.round),
    pullHistory: kept(patch.pullHistory, current.pullHistory),
    questionCommentId: kept(patch.questionCommentId, current.questionCommentId),
    questionAt: kept(patch.questionAt, current.questionAt),
    notices: kept(patch.notices, current.notices),
    nextTryAt: kept(patch.nextTryAt, current.nextTryAt),
    issueState: kept(patch.issueState, current.issueState),
    issueReadAt: kept(patch.issueReadAt, current.issueReadAt),
  });
}

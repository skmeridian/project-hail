import { createHash } from "node:crypto";

import { isFullCommitId } from "../util/commitId.js";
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

export interface BuildItem extends BuildItemKey {
  readonly state: BuildItemState;
  readonly reason: string | null;
  readonly optedBy: string | null;
  readonly optedAt: Date | null;
  readonly textHash: string | null;
  readonly textHashAt: Date | null;
  readonly plan: JsonValue | null;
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

/** Fields of a new row. Omitted fields are stored as null, except `attempts` (zero) and `revision` (zero). */
export interface BuildItemInsert extends BuildItemKey {
  readonly state: BuildItemState;
  readonly reason?: string | null;
  readonly optedBy?: string | null;
  readonly optedAt?: Date | null;
  readonly textHash?: string | null;
  readonly textHashAt?: Date | null;
  readonly plan?: JsonValue | null;
  readonly pullNumber?: number | null;
  readonly branch?: string | null;
  readonly marker?: string | null;
  readonly attempts?: number;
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

/** Start a fresh opt-in round while preserving prior pull request numbers. */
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
    failure: null,
    plan: null,
    result: null,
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
  /** False when the issue already has a row. The existing row is unchanged. */
  insert(row: BuildItemInsert): Promise<boolean>;
  /**
   * Writes only when the row is still `from` at `revision`. False when
   * another worker won or the row is absent. The same state is allowed, so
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
  /** Rows in `opening` or `open`, in issue order. A pull request not listed yet still has a row here. */
  inFlight(repo: BuildRepo): Promise<readonly BuildItem[]>;
}

/** SHA-256 of the title and body. CRLF and a bare CR become LF first. Comments are not part of it. */
export function hashIssueText(title: string, body: string): string {
  return createHash("sha256")
    .update(unixLines(title), "utf8")
    .update("\0")
    .update(unixLines(body), "utf8")
    .digest("hex");
}

function unixLines(text: string): string {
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

/** What the earlier part's own row says. `pullState` is not inferred from `state`. */
export interface EarlierPart {
  readonly state: BuildItemState;
  readonly pullState: BuildPullState | null;
}

export type PartStart =
  | { readonly action: "start" }
  | { readonly action: "wait" }
  | { readonly action: "stop"; readonly notice: boolean };

/**
 * Whether the next part may start. Part 1 may. A later part starts only when
 * the earlier part's row says its pull request is merged. Stopped or closed
 * without a merge stops the rest, and `notice` is true only the first time
 * (`decided` is the caller's memory of that one notice). A missing earlier
 * row waits. It is not "there is no earlier part".
 */
export function partMayStart(
  part: number,
  earlier: EarlierPart | null,
  decided: boolean,
): PartStart {
  if (!Number.isSafeInteger(part) || part < 1 || part > MAX_INT) {
    throw new TypeError("build item: part number must be a positive integer");
  }
  if (part === 1) return { action: "start" };
  if (earlier === null) return { action: "wait" };
  if (earlier.pullState === "merged") return { action: "start" };
  if (earlier.state === "stopped" || earlier.pullState === "closed") {
    return { action: "stop", notice: !decided };
  }
  return { action: "wait" };
}

/**
 * True when the parts are exactly 1..n and every one says its pull request
 * merged. Empty, a gap, a duplicate, or any other pull state is not done.
 */
export function parentDone(
  parts: readonly { readonly part: number; readonly pullState: BuildPullState | null }[],
): boolean {
  if (parts.length === 0) return false;
  const numbers = parts.map((item) => item.part).sort((left, right) => left - right);
  for (let index = 0; index < numbers.length; index += 1) {
    if (numbers[index] !== index + 1) return false;
  }
  return parts.every((item) => item.pullState === "merged");
}

/** A row that might be opening or holding an open pull request. */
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
 * The same cut as the retention rule (`updated_at < cutoff`).
 */
export function mayDeleteBuildItem(
  row: {
    readonly state: string;
    readonly updatedAt: Date;
    readonly issueState?: "open" | "closed" | null;
    readonly parentIssue?: number | null;
    readonly parentFinished?: boolean;
  },
  now: Date,
  keepDays: number,
): boolean {
  if (!(BUILD_ITEM_DELETABLE as readonly string[]).includes(row.state)) return false;
  if (row.issueState !== "closed" || row.parentFinished === false) return false;
  if (row.parentIssue !== undefined && row.parentIssue !== null && row.parentFinished !== true) {
    return false;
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

export function normaliseInsert(row: BuildItemInsert): BuildItemWrite {
  assertBuildKey(row);
  return assertWrite(row.issue, {
    state: row.state,
    reason: row.reason ?? null,
    optedBy: row.optedBy ?? null,
    optedAt: row.optedAt ?? null,
    textHash: row.textHash ?? null,
    textHashAt: row.textHashAt ?? null,
    plan: row.plan ?? null,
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
  return assertWrite(current.issue, {
    state: to,
    reason: kept(patch.reason, current.reason),
    optedBy: kept(patch.optedBy, current.optedBy),
    optedAt: kept(patch.optedAt, current.optedAt),
    textHash: kept(patch.textHash, current.textHash),
    textHashAt: kept(patch.textHashAt, current.textHashAt),
    plan: kept(patch.plan, current.plan),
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

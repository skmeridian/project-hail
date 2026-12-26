import { wasEdited } from "../forge/types.js";
import type { Actor, EditState, Sha } from "../forge/types.js";

/**
 * A reviewer definition that cannot be honoured. Thrown when a reviewer is
 * built, never while judging activity, so a bad definition stops start-up
 * instead of producing a wrong verdict later.
 */
export class ReviewerSpecError extends Error {
  /** A configuration mistake does not fix itself, so the worker must not retry it. */
  readonly retryClass = "fatal" as const;
  constructor(reviewerId: string, problem: string) {
    super(`reviewer "${reviewerId}": ${problem}`);
    this.name = "ReviewerSpecError";
  }
}

/** Longest pattern source accepted from configuration. */
export const MAX_PATTERN_LENGTH = 500;

/** Characters of a body that patterns are matched against. Longer bodies are cut, which bounds matching work. */
export const MAX_SCANNED_CHARS = 65_536;

/**
 * One account a reviewer answers through, as written in configuration.
 *
 * `id` is the forge's stable account id and the only thing compared. A login
 * can be renamed, or registered again by somebody else, and several forges
 * spell an app's login like a person's with a suffix; none of that can make
 * one account pass for another here. `login` is for people reading the file.
 * `bot` says what kind of account the id belongs to and is compared too.
 * Without it the kind is not compared: the id alone names one account.
 */
export interface ReviewerAccount {
  /** The forge's stable account id. */
  readonly id: string;
  /** Display only. Never compared, never resolved to an id. */
  readonly login?: string;
  /** True: an app, bot or service account. False: a person. Absent: not stated, so not compared. */
  readonly bot?: boolean;
}

// Digits, or a UUID with or without braces: the forms forges use for account ids. A login never fits.
const ACCOUNT_ID = /^(?:[0-9]{1,20}|\{?[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}\}?)$/u;

/** True when `value` has the form of a stable account id (digits or a UUID). A login is not an id. */
export function isAccountId(value: string): boolean {
  return ACCOUNT_ID.test(value);
}

/**
 * Builds the membership test for a reviewer's accounts.
 *
 * Invariant: an actor is the reviewer's only when the forge reports the same
 * stable account id AND, where the entry states it, the same kind of account. An actor without an id
 * matches nobody. A bot entry matches only an actor the forge marks as a bot,
 * so a person can never answer as a bot reviewer; a person entry never
 * matches an actor the forge marks as a bot. Logins are not consulted.
 *
 * An empty list, or an entry whose id is not an account id, is refused: a
 * reviewer that matched nobody could never answer.
 */
export function actorMatcher(
  reviewerId: string,
  accounts: readonly ReviewerAccount[],
): (a: Actor) => boolean {
  if (accounts.length === 0) {
    throw new ReviewerSpecError(reviewerId, "needs at least one account");
  }
  const botById = new Map<string, boolean | undefined>();
  for (const account of accounts) {
    if (!isAccountId(account.id)) {
      throw new ReviewerSpecError(
        reviewerId,
        "an account needs its stable id (digits or a UUID), not a login",
      );
    }
    if (botById.has(account.id) && botById.get(account.id) !== account.bot) {
      throw new ReviewerSpecError(
        reviewerId,
        "one account id is listed both as a bot and as a person",
      );
    }
    botById.set(account.id, account.bot);
  }
  return (actor) => {
    if (actor.id === undefined) return false;
    if (!botById.has(actor.id)) return false;
    const bot = botById.get(actor.id);
    if (bot === undefined) return true;
    return bot ? actor.isBot === true : actor.isBot !== true;
  };
}

/** The distinct account ids in a list. */
export function accountIds(accounts: readonly ReviewerAccount[]): Set<string> {
  return new Set(accounts.map((a) => a.id));
}

const HEX = /^[0-9a-f]+$/u;

/**
 * True when `named` identifies the commit `head`. Reviewers often abbreviate
 * a commit id, so a prefix of at least seven hex digits is accepted; anything
 * shorter, or not hex, names no commit. A review binds to the commit it
 * names and to no other.
 */
export function commitMatchesHead(named: string, head: Sha): boolean {
  const a = named.trim().toLowerCase();
  const b = head.trim().toLowerCase();
  if (a.length < 7 || b.length < 7 || !HEX.test(a) || !HEX.test(b)) return false;
  return a.length <= b.length ? b.startsWith(a) : false;
}

/**
 * Compiles a configured pattern (case-insensitive, multi-line, Unicode).
 * Refuses an empty, over-long or invalid source, and, when `captures` is
 * given, one with another number of capture groups.
 */
export function compilePattern(
  reviewerId: string,
  what: string,
  source: string,
  captures = 0,
): RegExp {
  if (source.length === 0 || source.length > MAX_PATTERN_LENGTH) {
    throw new ReviewerSpecError(
      reviewerId,
      `${what} must be 1 to ${String(MAX_PATTERN_LENGTH)} characters`,
    );
  }
  try {
    const groups = (new RegExp(`${source}|`, "imu").exec("")?.length ?? 1) - 1;
    if (captures > 0 && groups !== captures) {
      throw new ReviewerSpecError(
        reviewerId,
        `${what} needs exactly ${String(captures)} capture group(s)`,
      );
    }
    return new RegExp(source, "imu");
  } catch (err) {
    if (err instanceof ReviewerSpecError) throw err;
    throw new ReviewerSpecError(reviewerId, `${what} is not a valid regular expression`);
  }
}

/**
 * Prepares untrusted text for the patterns that take an approval away (a
 * finding, a refusal, work in progress): everything that could pass for a line
 * end becomes one, so that such a pattern finds as much as it can. The text is
 * cut to {@link MAX_SCANNED_CHARS}. What may approve is read from
 * {@link ownLines} instead.
 */
export function scannable(body: string): string {
  return body.slice(0, MAX_SCANNED_CHARS).replace(/\r\n?|[\u2028\u2029]/gu, "\n");
}

/**
 * Characters that some readers take for a line end and others do not. JavaScript's multi-line `^`
 * matches after them; a title or a message can hold them in the middle of a line.
 */
const SOFT_BREAK = /[\r\u2028\u2029]/u;

/** List marks in front of a line's own text: `- `, `2. `, `- [ ] `, also nested. */
const LIST_MARKS = /^\s*(?:(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)*/u;

/** What begins a quote or a block of code: `>` or a fence, and the HTML elements that hold either. */
const QUOTE_START = /^(?:>|`{3}|~{3})/u;
const HTML_QUOTE = /<\/?(?:blockquote|pre|details)(?![\w-])/iu;
const INDENTED_CODE = /^(?: {4}| {0,3}\t)/u;

/**
 * The lines that are surely the writer's own: everything before the first
 * `>` quote (also behind a list mark), fenced code block, `<blockquote>`,
 * `<pre>` or `<details>`, without indented lines. Pure. Takes the text as the
 * code host returned it.
 *
 * Invariant: **what grants something is read narrowly, what stops something is
 * read widely.** A pattern whose match can approve is matched against these
 * lines one at a time, without the multi-line flag. A pattern whose match
 * takes an approval away is matched against the whole {@link scannable} text.
 * A new pattern follows the same rule, and so do commands (`surelyBegins` in
 * `src/util/tags.ts`).
 *
 * Only `\n` and `\r\n` begin a line here. A lone `\r`, U+2028 or U+2029 does
 * not: it is a space, so what follows it inside a repeated title is no line of
 * the writer. But a quote or a block that would begin after one is taken for a
 * quote all the same.
 *
 * Invariant: whoever writes the pull request can make a reviewer quote text
 * of their choice, so quoted text never speaks for the reviewer. Where a
 * quote ends proves nothing: the text inside can hold a closing fence or tag
 * and open a new one, which leaves every mark in balance, and it can hold a
 * blank line, which ends a quote with `>` before its first line only. So
 * nothing after the first quote counts. A lone closing tag is treated the
 * same way.
 */
export function ownLines(body: string): string[] {
  const own: string[] = [];
  for (const line of body.slice(0, MAX_SCANNED_CHARS).split(/\r?\n/u)) {
    const parts = line.split(SOFT_BREAK);
    if (parts.some((part) => QUOTE_START.test(part.replace(LIST_MARKS, "")))) break;
    const tag = line.search(HTML_QUOTE);
    const mine = tag < 0 ? line : line.slice(0, tag);
    // For some readers a soft break begins a line, so code can start behind one.
    // Not an end: the lines of a nested list are indented as well.
    const code = parts.some((part) => INDENTED_CODE.test(part));
    own.push(code ? "" : mine.split(SOFT_BREAK).join(" "));
    if (tag >= 0) break;
  }
  return own;
}

/** Why an answer's words may not approve. Host-written: they reach the notice. */
export const HIDDEN_ANSWER = "the reviewer's approval is hidden on the code host";
export const CHANGED_ANSWER = "somebody else changed the reviewer's approval after it was posted";
export const UNKNOWN_EDITOR =
  "the reviewer's approval may have been changed after it was posted, and the code host does not say by whom";

/** A text the code host shows under an account's name, with what is known about later changes. */
export type EditableText = EditState & {
  readonly createdAt?: string;
  readonly updatedAt?: string;
};

/**
 * Whether the code host says that somebody other than the writer changed the
 * text last. An editor whose account is gone counts as somebody else.
 */
export function changedByAnother(text: EditableText, isWriter: (actor: Actor) => boolean): boolean {
  const editor = text.lastEditor;
  if (editor === undefined) return false;
  return editor === null ? text.edited === true : !isWriter(editor);
}

/**
 * Why a text cannot approve in its writer's name, or null when it can. An
 * account with write access can change or hide a comment of anybody, and the
 * text then still stands under the writer's name.
 *
 * Invariant: read narrowly, as everything that grants ({@link ownLines}). Only
 * a text that is shown, and that nobody changed or only the writer did, by
 * account id, passes. One of which the code host does not say who changed it,
 * or whether it was changed, does not.
 */
export function withheldApproval(
  text: EditableText,
  isWriter: (actor: Actor) => boolean,
): string | null {
  if (text.minimized === true) return HIDDEN_ANSWER;
  if (changedByAnother(text, isWriter)) return CHANGED_ANSWER;
  // A named editor that is not somebody else is the writer.
  if (text.lastEditor !== undefined && text.lastEditor !== null) return null;
  return wasEdited(text) === false ? null : UNKNOWN_EDITOR;
}

/** Milliseconds of an ISO time, or null when it does not parse. A time that cannot be read orders nothing. */
export function timeOf(iso: string | null | undefined): number | null {
  if (iso === null || iso === undefined) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * True when `iso` is strictly later than `floor`. With no floor everything
 * counts; with a floor, an unreadable time does not count (it cannot be
 * shown to come after).
 */
export function isAfter(iso: string | null | undefined, floor: number | null): boolean {
  if (floor === null) return true;
  const ms = timeOf(iso);
  return ms !== null && ms > floor;
}

/**
 * True once `minutes` have passed between `fromMs` and `now`. A window of 0
 * (or less) never elapses: that is how silence handling is switched off.
 */
export function windowElapsed(fromMs: number | null, now: Date, minutes: number): boolean {
  if (minutes <= 0 || fromMs === null) return false;
  return now.getTime() - fromMs >= minutes * 60_000;
}

/**
 * Checks limits every reviewer shares. Negative or fractional budgets would
 * make the summon budget meaningless, so they are refused up front.
 */
export function assertPolicy(
  reviewerId: string,
  policy: { readonly maxSummonsPerHead: number; readonly silenceMinutes: number },
): void {
  if (!Number.isInteger(policy.maxSummonsPerHead) || policy.maxSummonsPerHead < 0) {
    throw new ReviewerSpecError(reviewerId, "maxSummonsPerHead must be a whole number, 0 or more");
  }
  if (!Number.isFinite(policy.silenceMinutes) || policy.silenceMinutes < 0) {
    throw new ReviewerSpecError(reviewerId, "silenceMinutes must be 0 or more");
  }
  if (reviewerId.trim() === "") throw new ReviewerSpecError(reviewerId, "needs an id");
}

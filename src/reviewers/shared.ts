import type { Actor, Sha } from "../forge/types.js";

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
 * Normalises an account name for comparison: trimmed, lower-cased, and
 * without a trailing `[bot]`, because one forge can spell the same account
 * differently in different API responses.
 */
export function normaliseLogin(login: string): string {
  return login
    .trim()
    .toLowerCase()
    .replace(/\[bot\]$/u, "");
}

/**
 * Builds the membership test for a reviewer's accounts. An empty or blank
 * list is refused: a reviewer that matched nobody could never answer, and one
 * that matched a blank login could be impersonated by a malformed actor.
 */
export function actorMatcher(reviewerId: string, logins: readonly string[]): (a: Actor) => boolean {
  const known = new Set(logins.map(normaliseLogin));
  if (known.size === 0 || known.has("")) {
    throw new ReviewerSpecError(reviewerId, "needs at least one non-empty account name");
  }
  return (actor) => known.has(normaliseLogin(actor.login));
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
 * given, one without that many capture groups.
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
    if (groups < captures) {
      throw new ReviewerSpecError(reviewerId, `${what} needs ${String(captures)} capture group(s)`);
    }
    return new RegExp(source, "imu");
  } catch (err) {
    if (err instanceof ReviewerSpecError) throw err;
    throw new ReviewerSpecError(reviewerId, `${what} is not a valid regular expression`);
  }
}

/**
 * Prepares untrusted text for matching: CRLF and lone CR become LF so
 * line-anchored patterns behave the same on every platform, and the text is
 * cut to {@link MAX_SCANNED_CHARS}.
 */
export function scannable(body: string): string {
  return body.slice(0, MAX_SCANNED_CHARS).replace(/\r\n?/gu, "\n");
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

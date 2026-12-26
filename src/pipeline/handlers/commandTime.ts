import { TransientError } from "../../core/types.js";
import type { HoldRecord } from "../../core/types.js";
import type { Comment, PullRequest } from "../../forge/types.js";
import { wordsAfterTag } from "../../util/tags.js";

import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { recordFact, standingRow } from "./effect.js";

/**
 * What a command meant when it was written. A comment can be handled long
 * after that (a retry, polling, a worker that was down), and by then a commit
 * was pushed or a hold was placed that its author never saw.
 *
 * Every time compared here is one the code host stated. Hail's own clock is
 * never compared with it.
 */

/** Effect kind: a time of the code host at which the pull request was at a head. Key and head = the commit, detail `{ at }`. */
export const HEAD_AT_EFFECT = "head-at";
/**
 * Effect kinds: when the newest command that was handled and allowed was
 * written, for the two that answer an earlier one: `unhold` a `hold`, `on` an
 * `off`. One row per thread, detail `{ at }`.
 */
const ANSWERED_AT = { unhold: "unhold-at", on: "on-at" } as const;
/** A command that ends what an earlier one asked for. */
export type AnsweringCommand = keyof typeof ANSWERED_AT;
const NEWEST = "newest";
/** Shortest commit name a command may give, as in `bot:approve 1a2b3c4`. */
export const MIN_COMMIT_CHARS = 7;

const timeOf = (iso: string | undefined): number | null => {
  const ms = iso === undefined ? Number.NaN : Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

/**
 * When the text of a comment was written, in the code host's time: the last
 * edit, or the creation of a comment that is known to be unedited. Null when
 * the code host does not say. Pure.
 */
export function writtenAt(
  comment: Pick<Comment, "createdAt" | "updatedAt" | "edited" | "lastEditor">,
): Date | null {
  const unedited = comment.edited === false && (comment.lastEditor ?? null) === null;
  const ms = timeOf(unedited ? comment.createdAt : comment.updatedAt);
  return ms === null ? null : new Date(ms);
}

/**
 * Forgets since when the pull request is at `head`. Call it before the thread
 * moves there: a head that comes back after another one starts anew, and a
 * crash in between can only lose the record, never keep an old one.
 */
async function forgetHead(deps: HandlerDeps, threadKey: string, head: string): Promise<void> {
  await deps.effects.clearHead(threadKey, HEAD_AT_EFFECT, head);
}

/**
 * Moves the thread to the head of `pr` and records since when it is there.
 * `recorded` is the head the thread has now, null before the first one.
 * `allowed` re-reads consent before each write. Returns whether the head is new.
 *
 * Invariant: throws when somebody else moved the thread in between.
 */
export async function arriveAtHead(
  deps: HandlerDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  recorded: string | null,
  pr: Pick<PullRequest, "headSha" | "updatedAt">,
  allowed: () => Promise<void>,
): Promise<boolean> {
  const head = pr.headSha;
  const moved = recorded !== head;
  if (moved) {
    await allowed();
    await forgetHead(deps, threadKey, head);
    if (!(await deps.threads.setHead(threadKey, head, recorded))) {
      throw new TransientError("the recorded head changed meanwhile");
    }
  }
  // A command given later can then be placed after this head.
  await noteHead(deps, scope, threadKey, pr, allowed);
  return moved;
}

/**
 * Records that the pull request was at its head at `pr.updatedAt`, once the
 * thread is there. `allowed` re-reads consent before the write.
 *
 * Invariants:
 * - Head and time come from one answer of the code host, so whatever was
 *   pushed after that time is another head.
 * - The first time stands while the head stays.
 */
async function noteHead(
  deps: HandlerDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  pr: Pick<PullRequest, "headSha" | "updatedAt">,
  allowed: () => Promise<void>,
): Promise<void> {
  const head = pr.headSha;
  const key = { threadKey, kind: HEAD_AT_EFFECT, key: head, head };
  if ((await standingRow(deps, scope, key)) !== null) return;
  await allowed();
  await recordFact(deps, scope, key, { at: pr.updatedAt });
}

/**
 * Whether the pull request is known to have been at `head` before `comment`
 * was written, and still is. False whenever that cannot be shown.
 */
export async function headBefore(
  deps: HandlerDeps,
  scope: Pick<Scope, "host" | "repo">,
  threadKey: string,
  head: string,
  comment: Comment,
): Promise<boolean> {
  // A head the router has not seen yet has no record, or one from an earlier visit.
  if ((await deps.threads.get(threadKey))?.headSha !== head) return false;
  const key = { threadKey, kind: HEAD_AT_EFFECT, key: head, head };
  const at = (await standingRow(deps, scope, key))?.detail?.["at"];
  const known = typeof at === "string" ? timeOf(at) : null;
  const written = writtenAt(comment);
  return known !== null && written !== null && known < written.getTime();
}

/**
 * The commits a command names, in lower case: the word after its tag, where
 * that looks like one. A word of hexadecimal digits counts when it is long
 * enough or holds a decimal digit, so "bot:approve added" names none. Pure.
 */
export function commitsNamed(body: string, tag: string): readonly string[] {
  return wordsAfterTag(body, tag)
    .filter((word) => /^[0-9a-f]+$/iu.test(word))
    .filter((word) => word.length >= MIN_COMMIT_CHARS || /\d/u.test(word))
    .map((word) => word.toLowerCase());
}

/** Whether every named commit is `head`, and is named with enough characters. Pure. */
export function namesHead(named: readonly string[], head: string): boolean {
  return named.every(
    (commit) => commit.length >= MIN_COMMIT_CHARS && head.toLowerCase().startsWith(commit),
  );
}

/** When the newest allowed `name` of a thread was written; null when there was none. */
async function newestAnswer(
  deps: Pick<HandlerDeps, "effects">,
  threadKey: string,
  name: AnsweringCommand,
): Promise<number | null> {
  const row = await deps.effects.get(threadKey, ANSWERED_AT[name], NEWEST);
  const at = row?.detail?.["at"];
  return typeof at === "string" ? timeOf(at) : null;
}

/**
 * Remembers an allowed `unhold` or `on`, by when it was written. An older one
 * than the one known changes nothing, nor does one without a time.
 */
export async function noteAnswer(
  deps: Pick<HandlerDeps, "effects">,
  threadKey: string,
  name: AnsweringCommand,
  written: Date | null,
): Promise<void> {
  const known = await newestAnswer(deps, threadKey, name);
  if (written === null || (known !== null && known >= written.getTime())) return;
  await deps.effects.confirm(threadKey, ANSWERED_AT[name], NEWEST, { at: written.toISOString() });
}

/**
 * Whether what was asked for at `written` was over before Hail recorded it: an
 * allowed `name` is newer. False when a time is not known or both are equal,
 * so a hold and a stop count then.
 */
export async function isAnswered(
  deps: Pick<HandlerDeps, "effects">,
  threadKey: string,
  name: AnsweringCommand,
  written: Date | null,
): Promise<boolean> {
  const answered = await newestAnswer(deps, threadKey, name);
  return written !== null && answered !== null && written.getTime() < answered;
}

/**
 * Whether `hold` was asked for before `comment` was written, so that the
 * comment may lift it. The time was stored with the hold; for a hold without
 * one, its comment is read. False when there is no time or both are equal.
 */
export async function heldBefore(
  scope: Scope,
  hold: Pick<HoldRecord, "id" | "saidAt">,
  comment: Comment,
): Promise<boolean> {
  const written = writtenAt(comment);
  if (written === null) return false;
  let said = hold.saidAt;
  if (said === null && hold.id.startsWith("comment:")) {
    const target = { kind: "pr" as const, ...scope.pr };
    const asked = await scope.host.comments.get(scope.repo, hold.id.slice(8), target);
    said = asked === null ? null : writtenAt(asked);
  }
  return said !== null && said.getTime() < written.getTime();
}

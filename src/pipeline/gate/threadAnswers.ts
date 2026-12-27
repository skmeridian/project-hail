import { COMMIT_ID } from "../../util/commitId.js";
import { isListedBot } from "../../forge/types.js";
import type { Actor, EditState, ReviewThread, ThreadReply } from "../../forge/types.js";
import { decideThreadResolution } from "../protocol/claims.js";
import type { ThreadResolutionInput } from "../protocol/claims.js";

import type { GateInputs } from "./inputs.js";

const FIXED_IN = new RegExp(`^\\s*fixed in\\s+\`?(${COMMIT_ID})\\b`, "iu");
const NAMES_TEST = /\btests?\s*:\s*\S/iu;

/** The commit a `Fixed in <sha>` reply names, in lower case, or null for any other reply. Pure. */
export function namedFix(body: string): string | null {
  return FIXED_IN.exec(body)?.[1]?.toLowerCase() ?? null;
}

/**
 * The claim a reply written by the bot rests on, for `decideThreadResolution`:
 * `Fixed in <sha>` naming a test (`Test: ...`) is `verified` when the commit
 * is one of `verifiedFixes` and `refuted` otherwise. Any other reply is
 * `accepted` when the host has it on record as a decline or a deferral
 * (`settled`), and rests on no claim (`null`) when it has not. Pure; accepts
 * `\n` and `\r\n`.
 *
 * Invariant: a claim stands by the host's own record, never by what the reply
 * says. An account with write access can change the bot's reply.
 */
export function replyClaim(
  body: string,
  verifiedFixes: readonly string[],
  settled: boolean,
): ThreadResolutionInput["claim"] {
  const named = namedFix(body);
  if (named !== null) {
    const verified =
      NAMES_TEST.test(body) && verifiedFixes.some((sha) => sha.toLowerCase().startsWith(named));
    return verified ? "verified" : "refuted";
  }
  return settled ? "accepted" : null;
}

/**
 * True when a reply written by the bot answers its thread: the same rule by
 * which the host resolves a thread (`decideThreadResolution`). A recorded
 * decline or deferral answers too, but the host resolves nothing on it, so
 * such a thread passes only once somebody else has resolved it.
 */
export function isCanonicalReply(
  body: string,
  verifiedFixes: readonly string[],
  settled: boolean,
  published = true,
): boolean {
  return decideThreadResolution({
    requested: true,
    claim: replyClaim(body, verifiedFixes, settled),
    replyPublished: published,
  }).resolve;
}

/**
 * Where a review thread stands.
 *
 * - `answered`: Hail's own answer or a trusted person's word stands.
 * - `objected`: a trusted person, or another one whose word counts
 *   (`objections`), commented after Hail's answer. Whether the comment agrees
 *   is prose, so it takes that person's side: the thread waits until a trusted
 *   person resolves it.
 * - `unanswered`: neither, or an external reviewer commented after Hail's answer.
 */
export type ThreadStand = "answered" | "objected" | "unanswered";

const known = (id: string | undefined): id is string => id !== undefined && id !== "";

/** Whether an account is one of the trusted people, by id. A listed bot is none. Pure. */
function isTrusted(account: Actor | null, by: GateInputs["replyAuthors"]): boolean {
  return (
    known(account?.id) &&
    by.trustedIds.includes(account.id) &&
    !(by.bots !== undefined && isListedBot(account, by.bots))
  );
}

/**
 * Whether a reply under a trusted person's name is still that person's word.
 * An account with write access can change another account's comment, and it
 * then still stands under the first name.
 *
 * Invariant: by account id. A hidden reply does not count, nor does one that
 * was changed last by an account that is not trusted, or by one the code host
 * cannot name any more (`lastEditor` null). A code host that never names an
 * editor leaves `lastEditor` out: a changed reply cannot be recognised there
 * and counts, which the page of each such code host says.
 */
function isStillTheirs(reply: EditState, by: GateInputs["replyAuthors"]): boolean {
  if (reply.minimized === true) return false;
  if (reply.lastEditor === undefined || reply.edited === false) return true;
  return isTrusted(reply.lastEditor, by);
}

/**
 * Whether a reply is an answer of Hail's own that counts at this head: the
 * very reply the host recorded as a decline or a deferral, or one that names a
 * fix the host verified for this thread. `reviewed`: a review is required at
 * this head, which would see that a later commit undid what was measured or
 * declined at an earlier one. Pure.
 */
function isHailsAnswer(
  thread: string,
  reply: ThreadReply,
  by: GateInputs["replyAuthors"],
  reviewed: boolean,
): boolean {
  if (!known(reply.author?.id) || reply.author.id !== by.botId) return false;
  const counts = ({ at }: { readonly at: "measured" | "contained" }): boolean =>
    at === "measured" || reviewed;
  const settled = (by.settledReplies ?? []).some(
    (one) => one.thread === thread && one.reply === reply.id && counts(one),
  );
  const fixes = (by.verifiedFixes ?? []).filter((fix) => fix.thread === thread && counts(fix));
  return isCanonicalReply(
    reply.body,
    fixes.map(({ sha }) => sha),
    settled,
    reply.published,
  );
}

/**
 * What names a reply of a thread in `objections`: its id, or its place in the
 * thread where the code host gave no id. Pure.
 */
export function replyName(thread: ReviewThread, reply: ThreadReply): string {
  return reply.id ?? `${thread.id}#${String(thread.replies.indexOf(reply))}`;
}

/** What was said in a thread after Hail's last answer that counts. */
interface AfterAnswer {
  /** False when no answer of Hail's counts; `later` is then every reply. */
  readonly answered: boolean;
  readonly later: readonly ThreadReply[];
}

function afterAnswer(
  thread: ReviewThread,
  by: GateInputs["replyAuthors"],
  reviewed: boolean,
): AfterAnswer {
  const said = thread.replies.filter((reply) => reply.published && reply.body.trim() !== "");
  const at = said.findLastIndex((reply) => isHailsAnswer(thread.id, reply, by, reviewed));
  return { answered: at >= 0, later: said.slice(at + 1) };
}

/**
 * The newest comment after Hail's answer in a thread by a trusted person or
 * by another one whose word counts (`objections`), or null. Whatever it says, and also when somebody changed or hid it: it only
 * stops. Pure.
 */
export function commentAfterAnswer(
  thread: ReviewThread,
  by: GateInputs["replyAuthors"],
  reviewed: boolean,
): ThreadReply | null {
  const { answered, later } = afterAnswer(thread, by, reviewed);
  const objects = (reply: ThreadReply): boolean =>
    isTrusted(reply.author, by) || (by.objections ?? []).includes(replyName(thread, reply));
  return answered ? (later.findLast(objects) ?? null) : null;
}

/**
 * Where a thread stands, by who wrote in it and never by what a person or a
 * reviewer wrote. Pure.
 *
 * Invariants:
 * - Accounts are compared by id. A stranger's comment changes nothing: it can
 *   neither answer a thread nor hold it open. One in `objections` holds it
 *   open and answers nothing.
 * - Hail's answer ends when somebody who counts comments after it. After a
 *   person's comment, only a trusted person who resolves the thread settles it. After a reviewer's, its passing verdict on this head does
 *   (`openRemarks` leaves such a comment out).
 * - When a thread was resolved is not known, because GitHub does not say it.
 *   So a trusted person who resolved the thread first and objected afterwards
 *   counts as having settled it. Opening the thread again, or a hold, says
 *   otherwise.
 * - Where the code host does not say who resolved a thread, nobody could
 *   settle it that way: there a trusted person's comment is the decision, and
 *   one in `objections` waits for a trusted person's comment after it.
 */
export function standOf(
  thread: ReviewThread,
  by: GateInputs["replyAuthors"],
  reviewed: boolean,
): ThreadStand {
  const { answered, later } = afterAnswer(thread, by, reviewed);
  const word = later.some((reply) => isTrusted(reply.author, by) && isStillTheirs(reply, by));
  const objection = commentAfterAnswer(thread, by, reviewed);
  if (objection !== null) {
    if (!thread.resolved) return "objected";
    if (thread.resolvedBy !== undefined) {
      return isTrusted(thread.resolvedBy, by) ? "answered" : "objected";
    }
    if (!isTrusted(objection.author, by)) return "objected";
  }
  if (word) return "answered";
  const remarks = by.openRemarks ?? [];
  const ended = later.some(({ id = "" }) => remarks.includes(id));
  return answered && !ended ? "answered" : "unanswered";
}

/** The threads that hold a merge, by what is wrong with them. */
export interface BlockingThreads {
  /** Not resolved, or resolved while an objection stands. */
  readonly open: readonly ReviewThread[];
  /** Those of `open` in which somebody objects (`standOf`). */
  readonly objected: readonly ReviewThread[];
  /** Those of `objected` whose newest objection has no author any more. */
  readonly orphaned: readonly ReviewThread[];
  /** Resolved without an answer that stands. A thread the code host calls outdated needs none. */
  readonly silent: readonly ReviewThread[];
}

/** The one rule for which threads hold a merge, for the gate and for an entry in the merge queue. Pure. */
export function blockingThreads(
  threads: readonly ReviewThread[],
  by: GateInputs["replyAuthors"],
  reviewed: boolean,
): BlockingThreads {
  const stands = new Map(threads.map((thread) => [thread, standOf(thread, by, reviewed)]));
  const objected = threads.filter((thread) => stands.get(thread) === "objected");
  const orphaned = objected.filter(
    (thread) => commentAfterAnswer(thread, by, reviewed)?.author === null,
  );
  const open = threads.filter((thread) => !thread.resolved || objected.includes(thread));
  const silent = threads.filter(
    (thread) =>
      !open.includes(thread) && thread.outdated !== true && stands.get(thread) !== "answered",
  );
  return { open, objected, orphaned, silent };
}

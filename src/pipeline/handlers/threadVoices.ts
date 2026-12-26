/**
 * Whose word in a review thread can object to Hail's answer, and whether the
 * fixer was shown what they wrote.
 */
import { createHash } from "node:crypto";

import { idListed, isBotIdentity } from "../../authz/roles.js";
import type { Actor, ReviewThread, ThreadReply } from "../../forge/types.js";
import { countsUnread, requestCounts } from "../gate/changeRequests.js";
import { replyName } from "../gate/threadAnswers.js";
import { accountRole } from "./accountRole.js";
import type { KeptRoles } from "./accountRole.js";
import { accountOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";

/** One text of a review thread as the fixer was shown it. */
export interface ShownText {
  /** The id of the reply; "" for the opening comment, and where the code host gives none. */
  readonly id: string;
  /** Tells whether the text is still the same. */
  readonly digest: string;
}

/** A text of a thread, as it is now, for comparing it later. Pure. */
export function shownText({ id = "", body }: { readonly id?: string; body: string }): ShownText {
  return { id, digest: createHash("sha256").update(body).digest("hex").slice(0, 32) };
}

/** The id of the newest reply the fixer was shown, or null when it was shown none. Pure. */
export function newestShown(shown: readonly ShownText[]): string | null {
  return shown.findLast(({ id }) => id !== "")?.id ?? null;
}

/** Whether an account's word counts. `failure`: it does only because a read failed that may pass. */
interface Weight {
  readonly counts: boolean;
  readonly failure?: Error;
}

/**
 * Judges a person by the rule for requests for changes (`requestCounts`): an
 * account that can write to the repository or holds a role counts, and so does
 * one whose role or access could not be read.
 *
 * Invariant: by account id. `approval.change_requests` does not widen it: a
 * stranger's comment never counts here.
 */
async function weigh(
  deps: HandlerDeps,
  scope: Scope,
  actor: Actor,
  kept?: KeptRoles,
): Promise<Weight> {
  if (actor.isBot === true || isBotIdentity(accountOf(actor), scope.settings.authz.sources)) {
    return { counts: false };
  }
  const asked = { actor, reviewId: "thread", kept };
  const { failure, ...read } = await accountRole(deps, scope, asked);
  const role = { ...read, writes: read.writes ?? "unread" };
  const unsure = failure !== undefined && countsUnread(role, "writers");
  return { counts: requestCounts(role, "writers"), ...(unsure ? { failure } : {}) };
}

/**
 * The names (`replyName`) of the replies after Hail's first one in each thread by a person
 * who is not in `trustedIds` and whose word counts all the same (`weigh`).
 * Such a comment objects like a trusted person's; it settles nothing.
 *
 * Invariant: when each of them counts only because of a failure that may pass,
 * that failure is thrown, so the caller reads again.
 *
 * @param kept For a regular look at the merge queue: which entry it is about.
 */
export async function readObjections(
  deps: HandlerDeps,
  scope: Scope,
  threads: readonly ReviewThread[],
  trustedIds: readonly string[],
  kept?: KeptRoles,
): Promise<readonly string[]> {
  const selfIds = deps.self(scope.repo.forgeId).accountIds;
  const { externalReviewerIds } = scope.settings;
  const objections: string[] = [];
  const failures: Error[] = [];
  for (const thread of threads) {
    const { replies } = thread;
    const first = replies.findIndex(({ author }) => idListed(author?.id ?? "", selfIds));
    for (const reply of first < 0 ? [] : replies.slice(first + 1)) {
      const { author, body, published } = reply;
      if (author === null || !published || body.trim() === "") continue;
      const by = author.id ?? "";
      if (idListed(by, [...selfIds, ...externalReviewerIds, ...trustedIds])) continue;
      const { counts, failure } = await weigh(deps, scope, author, kept);
      if (counts) objections.push(replyName(thread, reply));
      if (failure !== undefined) failures.push(failure);
    }
  }
  const [failure] = failures;
  if (failure !== undefined && failures.length === objections.length) throw failure;
  return objections;
}

/**
 * Whether somebody whose word counts opened the thread or wrote in it: a
 * configured external reviewer, a person (`weigh`), or an account the code
 * host cannot name any more. Hail itself does not count.
 *
 * Invariant: when somebody counts only because of a failure that may pass, and
 * nobody else does, that failure is thrown, so the caller reads again.
 */
export async function takesPart(
  deps: HandlerDeps,
  scope: Scope,
  { author, replies }: ReviewThread,
  kept?: KeptRoles,
): Promise<boolean> {
  const selfIds = deps.self(scope.repo.forgeId).accountIds;
  let failed: Error | undefined;
  const authors = replies.filter(({ published }) => published).map((reply) => reply.author);
  for (const one of [author, ...authors]) {
    if (one === null || idListed(one.id ?? "", scope.settings.externalReviewerIds)) return true;
    if (idListed(one.id ?? "", selfIds)) continue;
    const { counts, failure } = await weigh(deps, scope, one, kept);
    if (counts && failure === undefined) return true;
    failed ??= failure;
  }
  if (failed !== undefined) throw failed;
  return false;
}

/**
 * Whether a thread holds a text the fixer was not shown in this form, by
 * somebody whose word counts: a configured external reviewer or a person
 * (`weigh`). New, changed and withheld texts alike.
 *
 * @param until Only the texts before this reply are looked at. Absent: all.
 */
export async function saysMoreThanShown(
  deps: HandlerDeps,
  scope: Scope,
  thread: ReviewThread,
  shown: readonly ShownText[],
  until?: string,
): Promise<boolean> {
  const selfIds = deps.self(scope.repo.forgeId).accountIds;
  const { externalReviewerIds } = scope.settings;
  const { author, body, replies } = thread;
  const end = until === undefined ? -1 : replies.findIndex(({ id }) => id === until);
  const before = end < 0 ? replies : replies.slice(0, end);
  const opening: ThreadReply = { author, body, published: true };
  for (const text of [opening, ...before]) {
    if (text.author === null || !text.published || text.body.trim() === "") continue;
    const now = shownText(text);
    if (shown.some(({ id, digest }) => id === now.id && digest === now.digest)) continue;
    const by = text.author.id ?? "";
    if (idListed(by, selfIds)) continue;
    if (idListed(by, externalReviewerIds)) return true;
    if ((await weigh(deps, scope, text.author)).counts) return true;
  }
  return false;
}

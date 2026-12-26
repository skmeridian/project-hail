import type { Account } from "../../authz/types.js";
import type { HandlerContext } from "../../core/types.js";
import type { Comment, PullRequest } from "../../forge/types.js";
import { findMarker, formatMarker } from "../../util/markers.js";
import { isStopId } from "../consent/index.js";
import { tagHint } from "../notices.js";
import { guardOutbound } from "../outboundGuard.js";

import {
  MIN_COMMIT_CHARS,
  commitsNamed,
  heldBefore,
  namesHead,
  noteAnswer,
  writtenAt,
} from "./commandTime.js";
import { holdsInForce } from "./holds.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { postOnce } from "./post.js";
import type { OncePost } from "./post.js";

/** Everything one command acts with. All of it was read from the forge or the store in this job. */
export interface Act {
  readonly deps: HandlerDeps;
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly pr: PullRequest;
  readonly actor: Account;
  readonly comment: Comment;
  /** Re-reads consent now; throws when the pull request may no longer be acted on. */
  readonly allowed: () => Promise<void>;
  /** Whether the current head was already there when the comment was written. */
  readonly sawHead: boolean;
}

/** Posts one host-written answer to a command, at most once per `(kind, key)` on the pull request. */
export async function refuse(
  act: Pick<Act, "deps" | "ctx" | "scope" | "threadKey">,
  kind: string,
  key: string,
  sentence: string,
  options: Pick<OncePost, "afterOff"> = {},
): Promise<void> {
  const { deps, ctx, scope, threadKey } = act;
  const namespace = scope.settings.markerNamespace;
  const text = guardOutbound(sentence, {
    origin: "host",
    maxChars: 1_000,
    commandTags: Object.values(scope.settings.tags),
  }).text;
  const fields = { kind, key };
  const body =
    namespace === null ? text : `${text}\n\n${formatMarker(namespace, "refusal", fields)}`;
  const result = await postOnce(deps, ctx, scope, {
    ...options,
    threadKey,
    effectKind: kind,
    effectKey: key,
    body,
    isThisPost: (comment) => {
      if (namespace === null) return comment.body.trim() === body.trim();
      const found = findMarker(comment.body, namespace, "refusal")?.fields;
      return found?.["kind"] === kind && found["key"] === key;
    },
  });
  ctx.log.event("command.refusal", { effect: kind, result });
}

/** The effect kind of the answer that a command does not count for the current head: key = the comment's id. */
export const HEAD_NOT_SHOWN_EFFECT = "command.head-not-shown";

/**
 * Whether a command that allows something for one commit (an approval, a
 * raised limit) counts for the current head. It does when it names that
 * commit. Otherwise nothing is recorded, and one answer per comment holds the
 * line that would count, with the head as it was read in this job.
 *
 * A raised limit may go without a commit, when the head was already there
 * when the command was written. An approval may not: a branch can be moved
 * away and forced back before Hail looks, and no time Hail knows shows that
 * the person was looking at another commit.
 */
export async function countsForHead(act: Act, name: "approve" | "extend"): Promise<boolean> {
  const { scope, comment, pr } = act;
  const tag = scope.settings.tags[name];
  const named = commitsNamed(comment.body, tag);
  if (named.length > 0 ? namesHead(named, pr.headSha) : name === "extend" && act.sawHead) {
    return true;
  }
  let why = "an approval has to name the commit it is for";
  if (named.length > 0) {
    why = `it does not name the current commit with at least ${String(MIN_COMMIT_CHARS)} characters`;
  } else if (name === "extend") {
    why =
      "the pull request changed after it was written, or Hail cannot tell which commit it was about";
  }
  const commit = pr.headSha.slice(0, 12);
  const sentence = `The command ${tagHint(tag)} was not counted: ${why}. The pull request is at commit ${commit} now. Look at that commit first. If you agree with it, comment ${tagHint(`${tag} ${commit}`)}.`;
  await refuse(act, HEAD_NOT_SHOWN_EFFECT, comment.id, sentence);
  return false;
}

/** The effect kind of the answer that some holds stay: key = the comment's id. */
export const HOLD_STAYS_EFFECT = "command.hold-stays";

/**
 * Lifts the holds that are older than the command. @returns false when one
 * stays: a newer one, or one without a time. That is said in one answer.
 */
export async function liftHolds(act: Act): Promise<boolean> {
  const { deps, scope, threadKey, comment, actor } = act;
  let stay = 0;
  // A comment that no job has handled may hold as well.
  const { byCommand } = await holdsInForce(deps, scope, threadKey, act.pr);
  for (const { id } of byCommand.filter((hold) => hold.unsure === true)) {
    await deps.holds.place(threadKey, id, "held by command", { id: "", login: "" });
  }
  for (const hold of await deps.holds.active(threadKey)) {
    // An `off` is no hold: only an opt-in answers it.
    if (isStopId(hold.id)) continue;
    if (await heldBefore(scope, hold, comment)) {
      await deps.holds.lift(threadKey, hold.id, { id: actor.id, login: actor.login });
    } else stay += 1;
  }
  // A hold that Hail finds only later, and that is older than this, is over too.
  await noteAnswer(deps, threadKey, "unhold", writtenAt(comment));
  if (stay === 0) return true;
  const tag = tagHint(scope.settings.tags.unhold);
  const sentence = `The pull request stays on hold: ${String(stay)} hold(s) are not older than this ${tag}, or it is not known when they were asked for. To lift a newer one, give the command again.`;
  await refuse(act, HOLD_STAYS_EFFECT, comment.id, sentence);
  return false;
}

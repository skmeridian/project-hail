import type { Account } from "../../authz/types.js";
import type { HandlerContext } from "../../core/types.js";
import type { Comment, PullRequest } from "../../forge/types.js";
import { findMarker, formatMarker } from "../../util/markers.js";
import { tagHint } from "../notices.js";
import { guardOutbound } from "../outboundGuard.js";

import { MIN_COMMIT_CHARS, commitsNamed, heldBefore, namesHead } from "./commandTime.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { postOnce } from "./post.js";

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

/** Posts one host-written refusal, at most once per `(kind, key)` on the pull request. */
export async function refuse(act: Act, kind: string, key: string, sentence: string): Promise<void> {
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
 * commit, or when the head was already there when it was written. Otherwise
 * nothing is recorded and one answer says how to give it again.
 */
export async function countsForHead(act: Act, name: "approve" | "extend"): Promise<boolean> {
  const { scope, comment, pr } = act;
  const tag = scope.settings.tags[name];
  const named = commitsNamed(comment.body, tag);
  if (named.length > 0 ? namesHead(named, pr.headSha) : act.sawHead) return true;
  const why =
    named.length > 0
      ? `it does not name the current commit with at least ${String(MIN_COMMIT_CHARS)} characters`
      : "the pull request changed after it was written, or Hail cannot tell which commit it was about";
  const sentence = `The command ${tagHint(tag)} was not counted: ${why}. Look at commit ${pr.headSha.slice(0, 12)} and, if it is right, give the command again with that commit after it.`;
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
  for (const hold of await deps.holds.active(threadKey)) {
    if (await heldBefore(scope, hold, comment)) {
      await deps.holds.lift(threadKey, hold.id, { id: actor.id, login: actor.login });
    } else stay += 1;
  }
  if (stay === 0) return true;
  const tag = tagHint(scope.settings.tags.unhold);
  const sentence = `The pull request stays on hold: ${String(stay)} hold(s) are not older than this ${tag}, or it is not known when they were asked for. To lift a newer one, give the command again.`;
  await refuse(act, HOLD_STAYS_EFFECT, comment.id, sentence);
  return false;
}

import type { HandlerContext } from "../../core/types.js";
import type { Comment } from "../../forge/types.js";
import { findMarker } from "../../util/markers.js";
import { mentionText } from "../../util/mentions.js";
import { INFORMATIONAL_NOTICES, MENTION_LEAD, noticeKey, renderNotice } from "../notices.js";
import type { Notice } from "../types.js";
import { NOTICE_EFFECT } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone } from "./effect.js";
import { postOnce } from "./post.js";
import type { EarlierPost, PostResult } from "./post.js";

/** The effect kind recording that people were mentioned for a stop: once per pull request and reason. */
export const MENTION_EFFECT = "notice.mention";

/**
 * Stands where these rows would name a commit, so that they outlast every
 * commit and {@link mentionAgain} can clear them together. It is no
 * hexadecimal text, so no real commit equals it.
 */
const ANY_HEAD = "any-head";

/** A person took the pull request up again: its next stop mentions people again, whatever the reason. */
export async function mentionAgain(deps: HandlerDeps, threadKey: string): Promise<void> {
  await deps.effects.clearHead(threadKey, MENTION_EFFECT, ANY_HEAD);
}

/**
 * The notice as versions before the step was part of the key posted it: one
 * for every step that failed for this reason at this head.
 *
 * Invariant: it stands for `notice` when its text names the same failed step,
 * or names none. A ledger row whose comment is gone (somebody deleted it)
 * stands too: which step it was about can no longer be told, and a notice a
 * person removed is not posted again.
 */
function withoutStep(notice: Notice, body: string, namespace: string | null): EarlierPost {
  const heading = body.split("\n", 1)[0];
  const old = { kind: notice.kind, reason: notice.reason, head: notice.head };
  return {
    effectKey: noticeKey(old),
    stands: (own, confirmed) => {
      const posted = own.filter((text) => {
        if (namespace === null) return text.split(/\r?\n/u, 1)[0] === heading;
        const fields = findMarker(text, namespace, "notice")?.fields;
        return fields !== undefined && isAbout(fields, old);
      });
      if (posted.length === 0) return confirmed;
      return posted.some((text) => {
        const named = /The job ([a-z][a-z0-9.-]*) failed/u.exec(text)?.[1];
        return named === undefined || named === notice.step;
      });
    },
  };
}

/** Whether marker fields name exactly this notice. A marker with a step never names one without. */
function isAbout(
  fields: Readonly<Record<string, string>>,
  notice: Pick<Notice, "kind" | "reason" | "head" | "step">,
): boolean {
  return (
    fields["kind"] === notice.kind &&
    fields["reason"] === notice.reason &&
    fields["head"] === notice.head &&
    fields["step"] === notice.step
  );
}

/** The configured names as this code host writes a mention, each once. Names come from the operator's configuration only. */
export function mentionsOf(scope: Pick<Scope, "host" | "settings">): readonly string[] {
  const { people, teams } = scope.settings.mentions;
  const { kind } = scope.host;
  const written = [
    ...people.map((name) => mentionText(kind, "person", name)),
    ...teams.map((name) => mentionText(kind, "team", name)),
  ];
  return [...new Set(written.filter((text) => text !== null))];
}

/** A comment's text for comparison: line endings apart, and without the line that mentions people. */
function comparable(body: string): string {
  const lines = body.split(/\r?\n/u).filter((line) => !line.startsWith(MENTION_LEAD));
  return lines.join("\n").trim();
}

/**
 * Posts a notice at most once per `(kind, reason, head)`, and per failed step
 * for a failed job.
 *
 * Invariants:
 * - The effect ledger holds the key, so a duplicated, retried or re-enqueued
 *   job posts nothing more.
 * - A post whose outcome is unknown is settled by reading the comments back
 *   for the notice's marker in a comment written by the bot's own account
 *   id; where the forge keeps no hidden markers, for the exact text. Who is
 *   mentioned is not part of that text, because the setting may change.
 * - Consent is re-read immediately before posting, and everything posted
 *   passes the outbound guard (`renderNotice`).
 * - Only a notice that waits for a person mentions anybody, and only the
 *   people and teams the operator configured. It does so once per pull
 *   request and reason (and failed step): the notice of the same stop at a
 *   later commit mentions nobody, until a person takes the pull request up
 *   again ({@link mentionAgain}). A row recorded in shadow mode, where
 *   nothing is posted, does not count.
 * - With `once`, that key takes the place of the notice's own: the notice is
 *   then posted once whatever the commit, and a retry command does not clear
 *   it. If the head moves while the outcome of a post is unknown, it may be
 *   posted twice; it is never taken for posted without proof.
 */
export async function postNotice(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  notice: Notice,
  once?: string,
): Promise<PostResult> {
  const namespace = scope.settings.markerNamespace;
  const key = once ?? noticeKey(notice);
  const { threadKey } = notice;
  const stop = once ?? noticeKey({ ...notice, head: ANY_HEAD });
  const mention = { threadKey, kind: MENTION_EFFECT, key: stop, head: ANY_HEAD };
  const wanted = INFORMATIONAL_NOTICES.includes(notice.kind) ? [] : mentionsOf(scope);
  const mentions = wanted.length > 0 && !(await isDone(deps, scope, mention)) ? wanted : [];
  // A notice known before this call says nothing about a mention that was cleared since.
  const known =
    mentions.length > 0 && (await isDone(deps, scope, { threadKey, kind: NOTICE_EFFECT, key }));
  const body = renderNotice(notice, {
    commandTags: Object.values(scope.settings.tags),
    markerNamespace: namespace,
    mentions,
  });
  const isThisPost = (comment: Comment): boolean => {
    if (namespace === null) return comparable(comment.body) === comparable(body);
    const fields = findMarker(comment.body, namespace, "notice")?.fields;
    return fields !== undefined && isAbout(fields, notice);
  };
  const result = await postOnce(deps, ctx, scope, {
    threadKey,
    effectKind: NOTICE_EFFECT,
    effectKey: key,
    ...(once === undefined ? { head: notice.head } : {}),
    body,
    isThisPost,
    ...(notice.step === undefined ? {} : { earlier: withoutStep(notice, body, namespace) }),
  });
  // `already` too, when reading the comments back proved an earlier attempt of this post.
  if (mentions.length > 0 && !known && (result === "posted" || result === "already")) {
    await markDone(deps, scope, mention);
  }
  return result;
}

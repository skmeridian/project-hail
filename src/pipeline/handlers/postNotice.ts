import type { HandlerContext } from "../../core/types.js";
import type { Comment } from "../../forge/types.js";
import { findMarker } from "../../util/markers.js";
import { noticeKey, renderNotice } from "../notices.js";
import type { Notice } from "../types.js";
import { NOTICE_EFFECT } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { postOnce } from "./post.js";
import type { PostResult } from "./post.js";

/**
 * Posts a notice at most once per `(kind, reason, head)`.
 *
 * Invariants:
 * - The effect ledger holds the key, so a duplicated, retried or re-enqueued
 *   job posts nothing more.
 * - A post whose outcome is unknown is settled by reading the comments back
 *   for the notice's marker in a comment written by the bot's own account
 *   id; where the forge keeps no hidden markers, for the exact text.
 * - Consent is re-read immediately before posting, and everything posted
 *   passes the outbound guard (`renderNotice`).
 */
export function postNotice(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease">,
  scope: Scope,
  notice: Notice,
): Promise<PostResult> {
  const namespace = scope.settings.markerNamespace;
  const body = renderNotice(notice, {
    commandTags: Object.values(scope.settings.tags),
    markerNamespace: namespace,
  });
  const normal = (value: string): string => value.replace(/\r\n/gu, "\n").trim();
  const isThisPost = (comment: Comment): boolean => {
    if (namespace === null) return normal(comment.body) === normal(body);
    const fields = findMarker(comment.body, namespace, "notice")?.fields;
    return (
      fields?.["kind"] === notice.kind &&
      fields["reason"] === notice.reason &&
      fields["head"] === notice.head
    );
  };
  return postOnce(deps, ctx, scope, {
    threadKey: notice.threadKey,
    effectKind: NOTICE_EFFECT,
    effectKey: noticeKey(notice),
    head: notice.head,
    body,
    isThisPost,
  });
}

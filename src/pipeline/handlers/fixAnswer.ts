/** The answer to a person who asked for a fix when there is nothing to fix. */
import type { HandlerContext, Job, NewJob } from "../../core/types.js";
import { findMarker, formatMarker } from "../../util/markers.js";
import { tagHint } from "../notices.js";
import { guardOutbound } from "../outboundGuard.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { postOnce } from "./post.js";
import type { PostResult } from "./post.js";

/** The effect kind of the one answer to a fix command, keyed by the comment that gave it. */
export const FIX_ANSWER_EFFECT = "command.fix-answer";

/** The fix job of a command, which names the comment that asked. */
export function askedFor(job: NewJob, commentId: string): NewJob {
  return { ...job, payload: { ...job.payload, askedIn: commentId } };
}

/** Whether a person's command asked for this fix job. */
export function answerIsAsked({ payload }: Pick<Job, "payload">): boolean {
  const { askedIn } = payload;
  return typeof askedIn === "string" && askedIn !== "";
}

/**
 * Posts one answer to the comment that asked for this fix job, or does
 * nothing (null) when no person asked.
 *
 * Invariants: at most one answer for each comment (`postOnce`: consent
 * re-read, the effect ledger, held back in shadow mode). The text is the
 * host's; nothing of the comment is repeated in it.
 */
export async function answerFixCommand(
  deps: HandlerDeps,
  ctx: HandlerContext,
  scope: Scope,
  at: { readonly threadKey: string; readonly head: string },
  sentence: string,
): Promise<PostResult | null> {
  const key = ctx.job.payload["askedIn"];
  if (typeof key !== "string" || key === "") return null;
  const { markerNamespace: namespace, tags } = scope.settings;
  const text = guardOutbound(
    `${sentence} Text after ${tagHint(tags.fix)} is not passed on to the fixer.`,
    { origin: "host", maxChars: 1_000, commandTags: Object.values(tags) },
  ).text;
  const marker =
    namespace === null
      ? ""
      : `\n\n${formatMarker(namespace, "refusal", { kind: FIX_ANSWER_EFFECT, key })}`;
  const result = await postOnce(deps, ctx, scope, {
    threadKey: at.threadKey,
    effectKind: FIX_ANSWER_EFFECT,
    effectKey: key,
    head: at.head,
    body: `${text}${marker}`,
    isThisPost: (comment) => {
      if (namespace === null) return comment.body.trim() === text.trim();
      const found = findMarker(comment.body, namespace, "refusal")?.fields;
      return found?.["kind"] === FIX_ANSWER_EFFECT && found["key"] === key;
    },
  });
  ctx.log.event("command.answer", { effect: FIX_ANSWER_EFFECT, result });
  return result;
}

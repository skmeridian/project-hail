/** Tells people that a fixer took their pull request out of the merge queue. */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { HandlerContext } from "../../core/types.js";
import type { MergeQueueEntry } from "../../forge/types.js";

import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone } from "./effect.js";
import { postOnce } from "./post.js";

/** The record that somebody else's queue entry was taken out for a fixer, keyed by the head. */
export const LEFT_QUEUE_EFFECT = "fix-left-queue";
/** The record that this was said on the pull request, keyed by the head. */
export const LEFT_QUEUE_TOLD_EFFECT = "fix-left-queue-told";

/** The pull request at the head the fixer was asked for. */
export interface LeftQueue {
  readonly kit: HandlerDeps;
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly threadKey: string;
  readonly head: string;
}

const row = ({ threadKey, head }: LeftQueue, kind: string) => ({
  ...{ threadKey, kind, key: head, head },
});

/**
 * Records that an entry is about to be taken out, unless Hail made it: that
 * one Hail queues again by itself. An entry that names nobody may be a person's.
 */
export async function noteLeftQueue(at: LeftQueue, entry: MergeQueueEntry): Promise<void> {
  const by = entry.enqueuedBy?.id;
  const { accountIds } = at.kit.self(at.scope.repo.forgeId);
  if (by !== undefined && by !== "" && accountIds.includes(by)) return;
  await markDone(at.kit, at.scope, row(at, LEFT_QUEUE_EFFECT));
}

const sentence = (pushed: boolean): string =>
  `Hail took this pull request out of the merge queue to work on it${pushed ? "" : "; nothing was pushed, so it can be queued again"}.`;

/** The sentence for the comment a round posts, or null when there is nothing to tell or it was told. */
export async function leftQueueSentence(at: LeftQueue, pushed: boolean): Promise<string | null> {
  const { kit, scope } = at;
  if (!(await isDone(kit, scope, row(at, LEFT_QUEUE_EFFECT)))) return null;
  return (await isDone(kit, scope, row(at, LEFT_QUEUE_TOLD_EFFECT))) ? null : sentence(pushed);
}

/** Records that a comment with the sentence stands. */
export function toldLeftQueue(at: LeftQueue): Promise<void> {
  return markDone(at.kit, at.scope, row(at, LEFT_QUEUE_TOLD_EFFECT));
}

/**
 * Makes sure that a fix job which ends without its summary still says it: in
 * the notice the job ends with, else in one short comment. A job that puts
 * the fixer back into the queue leaves it to the next one, and so does one
 * that throws: the record stands. Said once per head.
 */
export async function tellLeftQueue(
  at: LeftQueue,
  outcome: OutcomeWithFollowUps,
): Promise<OutcomeWithFollowUps> {
  const { kit, ctx, scope, threadKey, head } = at;
  const followUps = outcome.followUps ?? [];
  // No consent, or a pull request that is closed: nobody is to be told.
  if (outcome.reason === "no-consent" || outcome.reason === "pr-not-open") return outcome;
  if (outcome.kind === "superseded" && followUps.length === 0) return outcome;
  if (followUps.some((job) => job.kind === "run.fixer")) return outcome;
  const text = await leftQueueSentence(at, false);
  if (text === null) return outcome;
  const notice = followUps.find((job) => job.kind === "run.notice");
  const what = notice?.payload?.["what"];
  if (notice !== undefined && typeof what === "string") {
    await toldLeftQueue(at);
    const said = { ...notice, payload: { ...notice.payload, what: `${what} ${text}` } };
    return { ...outcome, followUps: followUps.map((job) => (job === notice ? said : job)) };
  }
  const body = `${text} (commit ${head.slice(0, 12)})`;
  await postOnce(kit, ctx, scope, {
    ...{ threadKey, effectKind: LEFT_QUEUE_TOLD_EFFECT, effectKey: head, head, body },
    isThisPost: (comment) => comment.body.includes(body),
  });
  return outcome;
}

/**
 * A person's answer to "the change is superseded": the command `review`,
 * given at that commit, says that the change is still needed. The review then
 * runs once more without the question, and its verdict counts.
 */
import type { NewJob, VerdictRecord } from "../../core/types.js";
import type { Act } from "./commandAct.js";
import { NOTICE_EFFECT, type Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone } from "./effect.js";
import { UNPUSHED_SOURCE } from "./reviewAtHead.js";
import { countsOnBase, presentBase } from "./reviewedBase.js";
import { unpushedReviewJob } from "./shadowLoop.js";
import { INTERNAL_SOURCE } from "./shared.js";
import { supersededQuestion } from "./superseded.js";

/** The effect kind of the answer. Its key is the question it answers, so it holds only for that state of the base's files. */
export const STILL_NEEDED_EFFECT = "still-needed";

const rowOf = (threadKey: string, question: string, head: string) => ({
  ...{ threadKey, kind: STILL_NEEDED_EFFECT, key: question, head },
});

/** Whether a person has said that the change is still needed, given what the base did (a question's id). */
export function isStillNeeded(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  question: string,
): Promise<boolean> {
  return isDone(deps, scope, rowOf(threadKey, question, ""));
}

/** Whether a review found the change superseded and a person has answered that. It then stands for nothing any more. */
export async function isAnswered(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  review: Pick<VerdictRecord, "detail"> | undefined,
): Promise<boolean> {
  const question = review === undefined ? null : supersededQuestion(review);
  return question !== null && (await isStillNeeded(deps, scope, threadKey, question));
}

/**
 * Takes the command `review` as that answer when the newest review at the
 * head says the change is superseded. Null: there is nothing to answer.
 *
 * Invariants:
 * - Only the caller's authorisation lets a person answer; nothing is read
 *   from the comment's text.
 * - The answer counts only for the head that was there when it was written.
 * - Only a review that counts on the present base is answered, as the review
 *   job reads it: a newer one on another branch does not hide it.
 * - It says nothing about any other finding and is no approval of a merge.
 *
 * @returns `"again"` for the pull request's head, or the job for a commit of
 * shadow mode, which the head itself knows nothing about.
 */
export async function takeStillNeeded(act: Act): Promise<"again" | readonly NewJob[] | null> {
  const { deps, ctx, scope, threadKey, pr, comment, sawHead } = act;
  if (!sawHead) return null;
  const head = pr.headSha;
  const history = await deps.agentStep.verdicts.history(threadKey);
  const present = await presentBase(scope, pr, history);
  // The diff of a commit of shadow mode is not on the code host, so only its branch can match.
  const unpushedOn = { ...present, diff: null };
  const newest = history
    .filter((row) =>
      row.source === INTERNAL_SOURCE
        ? row.headSha === head && countsOnBase(row, present)
        : row.source === UNPUSHED_SOURCE &&
          row.detail["builtOn"] === head &&
          countsOnBase(row, unpushedOn),
    )
    .at(-1);
  const question = newest === undefined ? null : supersededQuestion(newest);
  if (newest === undefined || question === null) return null;
  await markDone(deps, scope, rowOf(threadKey, question, head), { commentId: comment.id });
  ctx.log.event("review.still-needed", { head: newest.headSha });
  if (newest.source === INTERNAL_SOURCE) return "again";
  // The notice about the superseded change is answered, so the next one may be posted.
  await deps.effects.clearHead(threadKey, NOTICE_EFFECT, head);
  return [unpushedReviewJob(threadKey, head, newest.headSha)];
}

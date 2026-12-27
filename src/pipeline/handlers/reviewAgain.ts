/**
 * The command `review` at a commit whose newest review asks for changes: the
 * commit is reviewed once more, and the new verdict counts. It is a person's
 * way out when a finding contradicts what a maintainer has decided, for
 * example after a `Spec:` line was added to the description.
 */
import type { VerdictRecord } from "../../core/types.js";
import type { Act } from "./commandAct.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone } from "./effect.js";
import { newestReviewAt } from "./reviewAtHead.js";
import { presentBase } from "./reviewedBase.js";
import { INTERNAL_SOURCE } from "./shared.js";

/** The effect kind of the request. Its key names the one review it is about, so it leads to one more and not to a circle. */
export const REVIEW_AGAIN_EFFECT = "review-again";

const rowOf = (
  threadKey: string,
  { headSha, cycle }: Pick<VerdictRecord, "headSha" | "cycle">,
) => ({
  ...{ threadKey, kind: REVIEW_AGAIN_EFFECT, head: headSha },
  key: `${headSha}:${String(cycle)}`,
});

/** Whether a person asked for another review after this one. It then stands for nothing in the review step. */
export async function isAskedAgain(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  review: Pick<VerdictRecord, "headSha" | "cycle"> | undefined,
): Promise<boolean> {
  return review !== undefined && (await isDone(deps, scope, rowOf(threadKey, review)));
}

/** The member of a verdict that says how many reviews of its commit a person asked again for. */
const ASKED_AGAIN_DETAIL = "askedAgain";

function askedAgainOf({ detail }: Pick<VerdictRecord, "detail">): number {
  const count = detail[ASKED_AGAIN_DETAIL];
  return typeof count === "number" ? count : 0;
}

/**
 * How many reviews of `headSha` a person asked again for, up to `record` or,
 * without one, for the review that is being made. Each gets a post of its
 * own. Pure.
 */
export function askedAgainBefore(
  history: readonly VerdictRecord[],
  headSha: string,
  now: { readonly record: VerdictRecord } | { readonly asked: boolean },
): number {
  if ("record" in now) return askedAgainOf(now.record);
  const earlier = history
    .filter((row) => row.source === INTERNAL_SOURCE && row.headSha === headSha)
    .map(askedAgainOf);
  return Math.max(0, ...earlier) + (now.asked ? 1 : 0);
}

/** What a verdict records about it. */
export function askedAgainDetail(count: number): Readonly<Record<string, number>> {
  return count === 0 ? {} : { [ASKED_AGAIN_DETAIL]: count };
}

/**
 * Takes the command `review` as that request. False: there is no such review.
 *
 * Invariants:
 * - Only the caller's authorisation lets a person ask; nothing is read from
 *   the comment's text.
 * - It counts only for the head that was there when the command was written.
 * - Only a verdict that asks for changes is reviewed again. A pass stands.
 * - It is no approval, and the limits on review rounds hold as ever.
 */
export async function takeReviewAgain(act: Act): Promise<boolean> {
  const { deps, ctx, scope, threadKey, pr, comment, sawHead } = act;
  if (!sawHead) return false;
  const history = await deps.agentStep.verdicts.history(threadKey);
  const present = await presentBase(scope, pr, history);
  const newest = newestReviewAt(history, pr.headSha, present);
  if (newest?.verdict !== "changes") return false;
  await markDone(deps, scope, rowOf(threadKey, newest), { commentId: comment.id });
  ctx.log.event("review.again", { head: pr.headSha });
  return true;
}

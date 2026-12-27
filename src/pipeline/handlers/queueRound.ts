/**
 * Where the fixer works on a failure of the merge queue: on the newest base,
 * where the failure shows. At the pull request's own head the failing test
 * may not even exist.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { HandlerContext, NewJob } from "../../core/types.js";

import type { FixCheckout } from "./fixPorts.js";
import { DECIDE_MS, queueFailureAt } from "./queueElsewhere.js";
import type { Bound } from "./queueElsewhere.js";
import { stepJob } from "./stages.js";

/** The queue built on a commit the base branch does not have (yet). */
const BASE_BEHIND = "queue-base-behind";
/** The newest base conflicts with the pull request. */
const BASE_CONFLICT = "queue-base-conflict";

/** How long until the base is asked again: a pull request ahead in the queue lands within minutes, or never. */
const AGAIN_MS = 2 * 60_000;

/**
 * Effect kind: the gate was first asked to settle a conflict with the newest
 * base for a removal. Key: the commit and the time of the removal.
 */
export const QUEUE_CONFLICT_EFFECT = "queue-conflict";

/** Effect kind: the fixer was sent to work on a failure of the merge queue at this commit. Key: the commit. */
export const QUEUE_REPAIR_EFFECT = "queue-repair";

/**
 * Whether the fixer may work on a failure of the merge queue at this head.
 * Counted by commit over the life of the pull request: every repair makes a
 * new one, so a count that starts again there would never end. The same
 * commit again, after a crash or a retry, is not a second one.
 */
export async function mayRepair({ deps, threadKey, head }: Bound, max: number): Promise<boolean> {
  const rows = await deps.effects.list(QUEUE_REPAIR_EFFECT, { threadKey });
  return rows.filter(({ key }) => key !== head).length < max;
}

/** Counts this head. Called when the fixer can start, not for a round that waits or that a budget refused. */
export async function countRepair({ deps, threadKey, head }: Bound): Promise<void> {
  await deps.effects.record(threadKey, QUEUE_REPAIR_EFFECT, head);
}

/** When the gate was first asked to settle the conflict of this removal. */
async function firstConflict(
  { deps, threadKey, head }: Bound,
  removalAt: string,
  now: number,
): Promise<number> {
  const key = `${head}:${removalAt}`;
  const first = await deps.effects.get(threadKey, QUEUE_CONFLICT_EFFECT, key);
  if (first !== null) return first.updatedAt.getTime();
  await deps.effects.record(threadKey, QUEUE_CONFLICT_EFFECT, key);
  return now;
}

/** The checkout to work in, an answer that ends the job, or why no fixer can work on the failure. */
export type QueueStart =
  | { readonly checkout: FixCheckout }
  | { readonly outcome: OutcomeWithFollowUps }
  | { readonly gone: "never" | "conflict" };

/**
 * Gets the checkout for a round on the queue's failure: the host merged the
 * newest base into it, and pushed nothing.
 *
 * Invariants:
 * - Runs before a run or a budget is reserved: no answer here costs anything.
 * - A checkout that is not handed on is released.
 * - The commit the queue built on may be one of a pull request ahead in the
 *   queue. Without it on the base branch the failing test can pass for that
 *   reason alone, so the round waits, for as long as a removal is judged.
 * - A conflict is not settled here. The gate brings the branch up to date, and
 *   the new head starts the loop again. It gets its try however late the job
 *   runs: the time counts from that try, not from the removal. Until then the
 *   job stays queued: a look that found no fixer would start another one at
 *   once, again and again.
 */
export async function checkoutOnNewestBase(
  bound: Bound,
  ctx: HandlerContext,
  acquire: () => Promise<FixCheckout>,
): Promise<QueueStart> {
  const { threadKey, head } = bound;
  const failure = await queueFailureAt(bound, ctx);
  const checkout = await acquire();
  const { onBase } = checkout;
  let missing: "never" | "conflict" | null = null;
  try {
    const parent = failure?.parent;
    if (onBase?.kind === "conflict") missing = "conflict";
    else if (parent !== undefined && !(await checkout.contains(parent))) missing = "never";
  } catch (error) {
    await checkout.release();
    throw error;
  }
  if (missing === null) {
    ctx.log.event("fix.queue-base", { head, outcome: onBase?.kind ?? "not-asked" });
    return { checkout };
  }
  await checkout.release();
  const now = ctx.clock.now().getTime();
  const conflict = missing === "conflict";
  const since =
    failure === null
      ? null
      : conflict
        ? await firstConflict(bound, failure.removalAt, now)
        : Date.parse(failure.removalAt);
  const over = since === null || now >= since + DECIDE_MS;
  ctx.log.event("fix.queue-base", { head, outcome: missing, over });
  if (over) return { gone: missing };
  const job = stepJob("run.fixer", threadKey, head);
  const again: NewJob = {
    ...job,
    payload: { ...job.payload, source: "queue" },
    availableAt: new Date(now + AGAIN_MS),
  };
  return {
    outcome: {
      kind: "done",
      reason: conflict ? BASE_CONFLICT : BASE_BEHIND,
      summary: conflict
        ? "the newest base conflicts with the pull request; nothing was run"
        : "the base branch does not have the commit the merge queue built on yet",
      followUps: [...(conflict ? [stepJob("run.merge", threadKey, head)] : []), again],
    },
  };
}

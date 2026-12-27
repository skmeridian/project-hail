import { TransientError } from "../../core/types.js";
import type { Handler, NewJob } from "../../core/types.js";
import { currentChecks } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { ignore, isOutcome, readPr, scopeOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import type { GateDeps } from "./gateFacts.js";
import { showAtQueue } from "./queueCheck.js";
import { plannedLook } from "./queueHold.js";
import { lookForLateAnswer } from "./advisoryFix.js";
import { conflictWhileClear } from "./clearConflict.js";
import { factsOrTakeBack, showClear } from "./clearCheck.js";
import { onQueueRemoval } from "./queueElsewhere.js";
import { FIRST_ANSWER, showReviews, standingState } from "./reviewCheck.js";

/** Log event of a look that had nothing to do. */
const EVENT = "review-check.ignored";

/**
 * How long such a look waits after a comment or a check, so that one look
 * reads all of them, and the least time between two looks at a thread.
 */
export const REVIEW_LOOK_MS = 2 * 60_000;

/**
 * The look at the reviews that an event about them causes, for Hail's own
 * check. Empty unless the repository publishes the check and an external
 * review is part of it, or Hail follows an entry in the merge queue, where a
 * new thread counts too, or it publishes that nothing holds the pull request
 * back. Empty also when a look is queued already. The look for a late answer
 * of an advisory reviewer comes with it ({@link lookForLateAnswer}).
 *
 * An answer that arrives after the reviews passed wakes nothing by itself
 * where the gate waits for something else or a person was told a stop: without
 * this look the published pass would stand against it.
 *
 * Invariant: anybody may write reviews and comments, so however many arrive,
 * at most one look is queued, and one starts at most every
 * {@link REVIEW_LOOK_MS}. A queued look is never put off by a later event.
 *
 * @param delayMs How long to gather more events of the same kind first.
 */
export async function lookAtReviewCheck(
  deps: Pick<HandlerDeps, "clock" | "effects" | "forges" | "jobs" | "stages" | "threads" | "waits">,
  scope: Pick<Scope, "repo" | "settings">,
  threadKey: string,
  delayMs = 0,
): Promise<NewJob[]> {
  const due = deps.clock.now().getTime() + delayMs;
  const late = await lookForLateAnswer(deps, scope, threadKey, due, REVIEW_LOOK_MS);
  if (scope.settings.reviewCheck === undefined) return late;
  if (
    scope.settings.clearCheck === undefined &&
    deps.stages(scope.repo).external !== "required" &&
    (await plannedLook(deps, threadKey)) === undefined
  ) {
    return late;
  }
  const kind = "run.review-check";
  const known = await deps.jobs.list({ threadKey, kinds: [kind], limit: 5 });
  // One that is queued now reads the reviews later than this event.
  if (known.some(({ state }) => state === "queued")) return late;
  const last = Math.max(0, ...known.map(({ finishedAt }) => finishedAt?.getTime() ?? 0));
  const at = Math.max(due, last + REVIEW_LOOK_MS);
  const dedupeKey = `${threadKey}:${kind}`;
  return [...late, { kind, threadKey, dedupeKey, payload: {}, availableAt: new Date(at) }];
}

/**
 * The handler of `run.review-check`: corrects a published answer when the
 * reviews of the same commit no longer say so.
 *
 * Invariants:
 * - It only corrects the check. It ends no wait and starts no review, so it
 *   never counts as something that carries the thread. The steps it plans
 *   settle a conflict ({@link conflictWhileClear}) and a failure in another
 *   program's merge queue ({@link onQueueRemoval}).
 * - It reads no more than the check itself until Hail has published one at the
 *   head: before that the gate has not looked, and it publishes when it does.
 *   Only a look that a passed review asked for (`showPassNow`) may be the first.
 * - A pass that is in doubt goes back to pending, and an answer that settles
 *   it counts from there, so pending is brought up to date like the others.
 * - Reviews that cannot be read bring the job back: the answer that stands
 *   may be wrong.
 * - What the reviews say is decided by the gate's own conditions, and consent
 *   is read again before the write (`publishReviewCheck`).
 */
export function reviewCheckHandler(deps: GateDeps): Handler {
  return async (ctx) => {
    const scope = await scopeOf(deps, ctx, EVENT);
    if (isOutcome(scope)) return scope;
    const { host, repo, settings } = scope;
    if (settings.reviewCheck === undefined || writeModeOf(host, repo) !== "live") {
      return ignore(ctx, EVENT, "not-published", "Hail publishes no check here");
    }
    const pull = await readPr(scope);
    if (pull?.state !== "open" || host.checks.ownSource === undefined) {
      return ignore(ctx, EVENT, "not-open", "there is no open pull request to correct");
    }
    const head = pull.headSha;
    const runs = currentChecks(await host.checks.atCommit(repo, head), head);
    const source = await host.checks.ownSource();
    const first = ctx.job.payload[FIRST_ANSWER] === true;
    if (!first && standingState(runs, settings.reviewCheck, source) === null) {
      return ignore(ctx, EVENT, "no-check", "Hail has published no check at this commit");
    }
    const facts = await factsOrTakeBack(deps, ctx, scope, ctx.job.threadKey, head);
    const shown = await showReviews(deps, ctx, scope, facts);
    const cleared = await showClear(deps, ctx, scope, ctx.job.threadKey, head, facts);
    // Another merger goes on with this answer. The gate may have parked, so it does not see the conflict.
    const told: NewJob[] = [];
    const setup = deps.gateFor(repo, facts.rules);
    // Where Hail merges itself, its gate and its own queue entry see to both.
    const elsewhere = setup?.merge.mode === "manual";
    if (elsewhere && (cleared === "clear" || cleared === "fixing" || cleared === "merge-test")) {
      const { threadKey } = ctx.job;
      told.push(...(await onQueueRemoval({ deps, ctx, scope, setup, threadKey, head })));
    }
    // A failure of the queue goes first: the fixer's push is a new commit.
    if (elsewhere && cleared === "clear" && told.length === 0) {
      told.push(...(await conflictWhileClear(deps, ctx, scope, pull, facts)));
    }
    // The queue may merge on the commit it built before the entry is looked at again.
    if (pull.inMergeQueue !== false) {
      const { threadKey } = ctx.job;
      const atQueue = await showAtQueue({ deps, ctx, scope, threadKey }, facts);
      told.push(...(facts.newComments?.jobs ?? []), ...atQueue.told, ...atQueue.behind);
    }
    if (shown === "unread" || cleared === "unread") {
      throw new TransientError("what Hail's own check says could not be read");
    }
    return {
      kind: "done",
      reason: "review-check",
      summary: `the published answer was compared with the reviews (${shown})`,
      ...(told.length === 0 ? {} : { followUps: told }),
    };
  };
}

import { TransientError } from "../../core/types.js";
import type { Handler, NewJob } from "../../core/types.js";
import { currentChecks } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { ignore, isOutcome, readPr, scopeOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { readGateFacts } from "./gateFacts.js";
import type { GateDeps } from "./gateFacts.js";
import { showReviews, standingState } from "./reviewCheck.js";

/** Log event of a look that had nothing to do. */
const EVENT = "review-check.ignored";

/** How long such a look waits after a comment or a check, so that one look reads all of them. */
export const REVIEW_LOOK_MS = 2 * 60_000;

/**
 * The look at the reviews that an event about them causes, for Hail's own
 * check. Empty unless the repository publishes the check and an external
 * review is part of it, and when the same look is queued already.
 *
 * An answer that arrives after the reviews passed wakes nothing by itself
 * where the gate waits for something else or a person was told a stop: without
 * this look the published pass would stand against it.
 *
 * @param delayMs How long to gather more events of the same kind first.
 */
export async function lookAtReviewCheck(
  deps: Pick<HandlerDeps, "jobs" | "clock" | "stages">,
  scope: Pick<Scope, "repo" | "settings">,
  threadKey: string,
  delayMs = 0,
): Promise<NewJob[]> {
  if (scope.settings.reviewCheck === undefined) return [];
  if (deps.stages(scope.repo).external !== "required") return [];
  const kind = "run.review-check";
  const look: NewJob = { kind, threadKey, dedupeKey: `${threadKey}:${kind}`, payload: {} };
  if (delayMs === 0) return [look];
  // A second enqueue would put the queued look off again.
  const queued = await deps.jobs.list({ threadKey, states: ["queued"], kinds: [kind] });
  const availableAt = new Date(deps.clock.now().getTime() + delayMs);
  return queued.length > 0 ? [] : [{ ...look, availableAt }];
}

/**
 * The handler of `run.review-check`: corrects a published answer when the
 * reviews of the same commit no longer say so.
 *
 * Invariants:
 * - It only corrects the check. It plans no step, ends no wait and starts no
 *   review, so it never counts as something that carries the thread.
 * - It reads no more than the check itself until Hail has published one at the
 *   head: before that the gate has not looked, and it publishes when it does.
 * - A pass that is in doubt goes back to pending, and an answer that settles
 *   it counts from there, so pending is brought up to date like the others.
 * - Reviews that cannot be read bring the job back: the answer that stands
 *   may be wrong.
 * - What the reviews say is decided by the gate's own conditions, and consent
 *   is read again before the write (`publishReviewCheck`).
 */
export function reviewCheckHandler(deps: GateDeps): Handler {
  return async (ctx) => {
    const { threadKey } = ctx.job;
    const scope = await scopeOf(deps, ctx, EVENT);
    if (isOutcome(scope)) return scope;
    const { host, repo, settings } = scope;
    const { ownSource } = host.checks;
    if (settings.reviewCheck === undefined || writeModeOf(host, repo) !== "live") {
      return ignore(ctx, EVENT, "not-published", "Hail publishes no check here");
    }
    const pull = await readPr(scope);
    if (pull?.state !== "open" || ownSource === undefined) {
      return ignore(ctx, EVENT, "not-open", "there is no open pull request to correct");
    }
    const head = pull.headSha;
    const runs = currentChecks(await host.checks.atCommit(repo, head), head);
    const source = await ownSource.call(host.checks);
    if (standingState(runs, settings.reviewCheck, source) === null) {
      return ignore(ctx, EVENT, "no-check", "Hail has published no check at this commit");
    }
    const shown = await showReviews(deps, ctx, scope, await readGateFacts(deps, scope, threadKey));
    if (shown === "unread") {
      throw new TransientError("the reviews behind Hail's own check could not be read");
    }
    return {
      kind: "done",
      reason: "review-check",
      summary: `the published answer was compared with the reviews (${shown})`,
    };
  };
}

import { RateLimited, currentChecks, isHostError } from "../../forge/types.js";
import type { OwnCheckState } from "../../forge/types.js";
import { TransientError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import type { HandlerDeps, StagePolicy } from "./deps.js";
import type { Scope } from "./common.js";
import type { GateDeps, GateFacts } from "./gateFacts.js";
import { readGateFacts } from "./gateFacts.js";
import { hasUnheard, mayAct, queueBlocks } from "./queueBlock.js";
import type { QueueBlock } from "./queueBlock.js";
import { queueFailureHeld } from "./queueElsewhere.js";
import { publishReviewCheck, reviewCheckState, standingState } from "./reviewCheck.js";
import type { ReviewCheckResult } from "./reviewCheck.js";

/** Why the check that nothing holds the pull request back says what it says. A fixed list: people and programs read it. */
export type ClearReason =
  | "clear"
  | "off"
  | "hold"
  | "stopped"
  | "unreadable"
  | "not-reviewed"
  | "new-head"
  | "fixing"
  | "merge-test";

/** What the check says after its reason. Fixed words: nothing from the pull request or a model is published. */
const WORDS: Readonly<Record<ClearReason, string>> = {
  clear: "This commit passed its reviews, and nobody holds the pull request.",
  off: "A person switched Hail off for this pull request with a comment.",
  hold: "A merge hold is in force. Lift the hold.",
  stopped: "An operator stopped all merging.",
  unreadable: "Hail could not read whether somebody holds the pull request.",
  "not-reviewed": "The reviews of this commit are not finished, or ask for changes.",
  "new-head": "This commit is new. Its reviews are not finished.",
  fixing: "A fix is being made at this commit.",
  "merge-test": "The merge queue removed this commit. A person decides.",
};

/** The blocks of a queued pull request that hold back this check too, strongest first. */
const HOLDS: readonly (readonly [what: string, reason: ClearReason])[] = [
  ["off", "off"],
  ["hold", "hold"],
  ["kill-switch", "stopped"],
];

/** What the check says about a head. */
export interface Clear {
  readonly state: Extract<OwnCheckState, "success" | "pending">;
  readonly reason: ClearReason;
  /** A person or an operator is in the way, or that could not be read: a success goes back also without consent. */
  readonly stops: boolean;
}

/** The title of the check: the reason, a colon and its words. */
export const clearTitle = (reason: ClearReason): string => `${reason}: ${WORDS[reason]}`;

/**
 * What the check says about the head of `facts`. Null: nothing new, because
 * the reviews could not be read, a comment still waits for its job, or Hail
 * may not work on the pull request. Pure.
 *
 * Invariants:
 * - `success` only when the reviews passed at exactly this commit, by the
 *   rule of the other check, the pull request is opted in, and there is no
 *   `off`, no hold and no operator's stop.
 * - A hold and an `off` count from the moment they are written. What of them
 *   could not be read counts as there.
 * - Open review threads, a person's request for changes, drafts and other
 *   checks are not in it. The code host shows those itself.
 *
 * @param killSwitch Null when it could not be read.
 * @param newHead The newest review was of an earlier commit.
 */
export function clearState(
  facts: GateFacts | null,
  killSwitch: boolean | null,
  stages: Pick<StagePolicy, "external">,
  newHead = false,
): Clear | null {
  const blocks = queueBlocks(facts, killSwitch);
  const held = (what: string): QueueBlock | undefined =>
    blocks.find((block) => block.what === what);
  const known = HOLDS.find(([what]) => (held(what)?.detail ?? null) !== null);
  if (known !== undefined) return { state: "pending", reason: known[1], stops: true };
  if (facts === null || HOLDS.some(([what]) => held(what) !== undefined)) {
    return { state: "pending", reason: "unreadable", stops: true };
  }
  if (!mayAct(facts)) return null;
  const { snapshot, inputs } = facts;
  const reviews = reviewCheckState(snapshot, inputs, stages);
  if (reviews === null) return null;
  if (reviews === "success") {
    return hasUnheard(facts) ? null : { state: "success", reason: "clear", stops: false };
  }
  const reason = reviews === "pending" && newHead ? "new-head" : "not-reviewed";
  return { state: "pending", reason, stops: false };
}

/**
 * Publishes at the pull request's head whether anything holds it back
 * (`checks.publish.clear`), when the check does not say so already. For a
 * merger that is not Hail: it reads the holds that only Hail knows.
 *
 * Invariants:
 * - Off by default. Nothing is written in shadow mode.
 * - A hold, an `off` and an operator's stop take a success back to pending,
 *   also without consent, and so does each of them that cannot be read (ADR
 *   0017). Nothing else is written without consent.
 * - Everything is read again right before the write leaves, after every wait. A
 *   success is taken back unless that read shows that nothing is in the way any
 *   more: another reason, or a read that fails, does not keep it. Anything else
 *   is published only when the read says the same.
 *
 * @param facts Null when they could not be read.
 */
export async function showClear(
  deps: GateDeps,
  ctx: Pick<HandlerContext, "lease" | "log" | "job" | "signal">,
  scope: Scope,
  threadKey: string,
  head: string,
  facts: GateFacts | null,
): Promise<ReviewCheckResult | "unread" | "clear" | "fixing" | "merge-test"> {
  const { clearCheck } = scope.settings;
  if (clearCheck === undefined) return "off";
  const stages = deps.stages(scope.repo);
  const killSwitch = (): Promise<boolean | null> => deps.facts.killSwitch().catch(() => null);
  const last = await deps.verdicts.latest(threadKey, "internal");
  const newHead = last !== null && last.headSha !== head;
  const clear = clearState(facts, await killSwitch(), stages, newHead);
  // A failure in the merge queue takes a success back, also without the opt-in (ADR 0018).
  const failed = await queueFailureHeld({ deps, scope, threadKey, head });
  let shown = clear;
  if (failed !== null && clear?.stops !== true) {
    shown = { state: "pending", reason: failed, stops: true };
  } else if (clear?.state === "success" && (await fixerAtWork(deps, threadKey, head))) {
    shown = { state: "pending", reason: "fixing", stops: false };
  }
  if (shown === null) return "off";
  const { state, reason, stops } = shown;
  const still = async (): Promise<boolean> => {
    let now: GateFacts;
    try {
      now = await readGateFacts(deps, ctx, scope);
    } catch (error) {
      // What was read in the way stays in the way. Anything else is tried again by the job.
      if (stops && isUnread(error)) return true;
      throw error;
    }
    const { pr } = now.snapshot;
    if (pr.ok && pr.value.headSha !== head) return false;
    const held = await queueFailureHeld({ deps, scope, threadKey, head });
    if (reason === "merge-test") return held === reason;
    const busy = held === "fixing" || (await fixerAtWork(deps, threadKey, head));
    if (reason === "fixing") return busy;
    // A success must not land while that failure stands, or beside a fixer.
    if (reason === "clear" && (held !== null || busy)) return false;
    const next = clearState(now, await killSwitch(), stages, newHead);
    return stops ? next?.reason !== "clear" : next?.reason === reason;
  };
  const published = await publishReviewCheck(deps, ctx, scope, {
    ...{ threadKey, head, state, still },
    clear: { name: clearCheck, reason, title: clearTitle(reason), takesBack: stops },
  });
  // Said, and not settled: a caller that can come back does.
  if (reason === "unreadable") return "unread";
  if (published !== "stands") return published;
  return reason === "clear" || reason === "fixing" || reason === "merge-test" ? reason : published;
}

/** Whether a fixer is queued or runs for this head. */
async function fixerAtWork(deps: HandlerDeps, threadKey: string, head: string): Promise<boolean> {
  const jobs = await deps.jobs.list({
    threadKey,
    kinds: ["run.fixer"],
    states: ["queued", "claimed"],
  });
  return jobs.some(({ payload }) => payload["headSha"] === head);
}

/**
 * Takes a success back before a fixer starts at the head. Another merger could
 * otherwise merge the commit, or queue it again, while it is being fixed. The
 * next look says clear again when the round ended without a push.
 *
 * Invariant: returns only when no success stands. Otherwise it throws, so the
 * fixer does not start and does not take the pull request out of the queue.
 */
export async function holdBackForFix(
  deps: HandlerDeps,
  ctx: Pick<HandlerContext, "lease" | "log" | "job">,
  scope: Scope,
  threadKey: string,
  head: string,
): Promise<void> {
  const { host, repo, settings } = scope;
  const { clearCheck: name } = settings;
  if (name === undefined || host.checks.ownSource === undefined) return;
  const source = await host.checks.ownSource();
  const runs = currentChecks(await host.checks.atCommit(repo, head), head);
  if (standingState(runs, name, source) !== "success") return;
  const clear = { name, reason: "fixing", title: clearTitle("fixing"), takesBack: false } as const;
  const state = "pending" as const;
  const said = await publishReviewCheck(deps, ctx, scope, { threadKey, head, state, runs, clear });
  if (said !== "stands")
    throw new TransientError("the check for the other merger was not taken back");
}

const isRateLimit = (error: unknown): boolean =>
  error instanceof RateLimited || isHostError(error, "rate_limited");

/** Whether a read failed because the code host gave no answer. */
const isUnread = (error: unknown): boolean =>
  isHostError(error) || error instanceof RateLimited || error instanceof TransientError;

/**
 * The facts of a look, for a caller that calls {@link showClear} with them.
 * Where the code host does not give them, the job is tried again. From its
 * second try on, a success goes back first: a hold that cannot be read counts
 * as there. The first failure alone takes nothing back, because it is mostly
 * over within seconds and a merger would drop the pull request for it. A rate
 * limit is no such failure: its end may be far away.
 */
export async function factsOrTakeBack(
  deps: GateDeps,
  ctx: HandlerContext,
  scope: Scope,
  threadKey: string,
  head: string,
): Promise<GateFacts> {
  try {
    return await readGateFacts(deps, ctx, scope);
  } catch (error) {
    if (isUnread(error) && (ctx.job.attempts > 1 || isRateLimit(error))) {
      try {
        await showClear(deps, ctx, scope, threadKey, head, null);
      } catch (second) {
        if (!isUnread(second)) throw second;
        ctx.log.event("checks.publish-refused", { repo: scope.repo.slug, head, reason: "unread" });
      }
    }
    throw error;
  }
}

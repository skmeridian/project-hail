import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import type { HandlerContext, NewJob } from "../../core/types.js";
import { decideBaseDrift } from "../merge/drift.js";
import { readMergeability } from "./baseDrift.js";
import { isOutcome } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { agentStepDeps } from "./ports.js";
import type { StepHandler } from "./ports.js";
import { endOnOff, runWatched } from "./runWatch.js";
import { governRound } from "./shared.js";
import { consentStop, openStage } from "./stageKit.js";
import { stepJob } from "./stages.js";
import {
  alreadyShadowed,
  barred,
  headChanged,
  idle,
  pushMerge,
  stop,
  UPDATE_SKIPPED_EVENT,
} from "./syncPush.js";
import type { Update } from "./syncPush.js";
import type { SyncSettings } from "./syncPorts.js";

/**
 * The job that settles a conflict git itself met. It says so, because the code
 * host may show no conflict there: the job must not go back to the gate for
 * that, which would ask for the same update again.
 */
function conflictMetJob(threadKey: string, headSha: string): NewJob {
  const job = stepJob("run.resolve-conflict", threadKey, headSha);
  return { ...job, payload: { ...job.payload, conflictMet: true } };
}

/** Whether the job was asked for because git met a conflict, see {@link conflictMetJob}. */
export const conflictMet = ({ job }: HandlerContext): boolean =>
  job.payload["conflictMet"] === true;

/**
 * The pull request read fresh and the settings, or the outcome that ends the
 * job before any work. `own` is what the step adds to every {@link Update}.
 */
export async function enter(
  kit: HandlerDeps,
  ctx: HandlerContext,
  own: Pick<Update, "tries"> = {},
): Promise<{ readonly update: Update; readonly settings: SyncSettings } | OutcomeWithFollowUps> {
  const target = await openStage(kit, ctx, UPDATE_SKIPPED_EVENT);
  if (isOutcome(target)) return target;
  const settings = agentStepDeps(kit).sync.settingsFor(target.repo);
  if (settings === null) {
    ctx.log.event(UPDATE_SKIPPED_EVENT, { reason: "repo-not-configured" });
    return { kind: "ignored", reason: "repo-not-configured", summary: "nothing is configured" };
  }
  const { threadKey, payload } = ctx.job;
  await endOnOff(kit, ctx, target, threadKey);
  const withdrawn = await consentStop(kit, ctx, UPDATE_SKIPPED_EVENT, target.pr);
  if (withdrawn !== null) return withdrawn;
  const { headSha } = target.pull;
  const asked = payload["headSha"];
  const update: Update = { kit, ctx, target, threadKey, headSha, ...own };
  if (typeof asked === "string" && asked !== headSha) return headChanged(update, asked, headSha);
  return { update, settings };
}

/**
 * Builds the handler for `run.update-branch`: the host merges the base branch
 * into the pull request's branch and pushes the merge commit.
 *
 * Invariants (each has a test):
 * - No model is called. A merge that conflicts pushes nothing and goes to
 *   `run.resolve-conflict`, which settles it or ends it in one notice.
 * - The branch is updated only when the code host says now that it lacks
 *   commits of its base and the sync policy asks for an up-to-date branch.
 *   Everything else goes back to the gate, after a delay and only a bounded
 *   number of times per head, then to a person.
 * - The host never rebases and never forces a push, and never pushes to a
 *   fork, to a branch others work from, to one that waits in a merge queue or
 *   to one of a stack.
 * - The governor is asked with the tip that was merged, before the push.
 * - Holds and an `off` nobody handled yet are looked for before any work.
 *   Right before the push they are read again, and with them consent,
 *   ownership, the head and the base branch. After the push has inspected
 *   the commits, consent, an unhandled `off` and holds are read once more,
 *   and a no or a failed read sends nothing.
 * - A verdict is bound to its commit, so the new head goes to the first
 *   enabled stage. The update is spent as clean: it costs a round only when
 *   that head is then reviewed, which the governor finds out by itself.
 * - The agents that wrote the old head stay on record as authors of the new
 *   one, so none of them reviews its own change after an update.
 * - A repeated job, and one that died after its push, push nothing twice and
 *   still carry the thread on.
 * - Shadow mode does all of it but the push, and ends the thread at this head.
 */
export function createUpdateBranchHandler(kit: HandlerDeps): StepHandler {
  const deps = agentStepDeps(kit);
  return async (ctx) => {
    const entered = await enter(kit, ctx);
    if (!("update" in entered)) return entered;
    const { update, settings } = entered;
    const { target, threadKey, headSha } = update;
    const { pull, host } = target;
    if (await alreadyShadowed(update)) {
      ctx.log.event(UPDATE_SKIPPED_EVENT, { reason: "update-already-shadowed" });
      return {
        kind: "ignored",
        reason: "update-already-shadowed",
        summary: "shadow mode already ran the update of this head",
      };
    }
    // The gate's own read: what sent the job here is seen here too.
    const { behindBase, baseHasQueue = false } = await readMergeability(
      ...([host, pull, settings.requireUpToDate] as const),
    );
    const drift = decideBaseDrift({
      ...{ behindBase, baseHasQueue },
      policy: settings.policy,
      requireUpToDate: settings.requireUpToDate,
      strategy: "merge",
      at: "gate",
    });
    if (drift.kind !== "update-branch") return idle(update, settings, `drift-${drift.kind}`);
    if (pull.headIsFork) {
      const why = "The head of this pull request is in a fork, and Hail never pushes to a fork.";
      return stop(update, "fork-head", why);
    }
    const bar = await barred(update, pull);
    if (bar !== null) return bar;

    const checkout = await deps.sync.acquire({
      ...{ pull, headSha, threadKey },
      ...{ jobId: ctx.job.id, signal: ctx.signal },
      onActivity: () => ctx.activity(),
    });
    if ("movedTo" in checkout) return headChanged(update, headSha, checkout.movedTo);
    try {
      await ctx.heartbeat();
      // The operator's command that rebuilds a lockfile may take minutes, so a stop ends it.
      const merged = await runWatched(kit, ctx, (signal) => checkout.mergeBase(signal));
      if (merged.kind === "up-to-date") return await idle(update, settings, "contains-base");
      if (merged.kind === "conflict") {
        ctx.log.event("update.conflict", { head: headSha, base: merged.baseSha });
        return {
          ...{ kind: "done", reason: "conflict", summary: "the merge conflicts" },
          followUps: [conflictMetJob(threadKey, headSha)],
        };
      }
      const { baseSha } = merged;
      const question = { threadKey, headSha, step: "update", baseSha, conflict: false } as const;
      const governed = await governRound(deps, question, ctx.log);
      if (governed.stopped !== null) return governed.stopped;
      return await pushMerge(update, settings, checkout, merged);
    } finally {
      await checkout.release();
    }
  };
}

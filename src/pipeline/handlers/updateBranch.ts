import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { decideBaseDrift } from "../merge/drift.js";
import { isOutcome } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { agentStepDeps } from "./ports.js";
import type { StepHandler } from "./ports.js";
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

/**
 * Builds the handler for `run.update-branch`: the host merges the base branch
 * into the pull request's branch and pushes the merge commit.
 *
 * Invariants (each has a test):
 * - No model is called. A merge that conflicts is handed to
 *   `run.resolve-conflict`, if the governor allows a resolution, and nothing
 *   is pushed.
 * - The branch is updated only when the code host says now that it lacks
 *   commits of its base and the sync policy asks for an up-to-date branch.
 *   Everything else goes back to the gate, after a delay and only a bounded
 *   number of times per head, then to a person.
 * - The host never rebases and never forces a push, and never pushes to a
 *   fork or to a branch that waits in a merge queue.
 * - A stacked pull request is never updated: neither one based on the branch
 *   of another open pull request, nor one another is based on.
 * - A pull request on hold is left alone. The holds are read before the merge
 *   and again before the push, and holds that cannot be read push nothing.
 * - The governor is asked with the tip that was merged, before the push.
 *   Consent, ownership and the head are read again before the push.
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
  return async (ctx): Promise<OutcomeWithFollowUps> => {
    const target = await openStage(kit, ctx, UPDATE_SKIPPED_EVENT);
    if (isOutcome(target)) return target;
    const { pull, repo, host } = target;
    const withdrawn = await consentStop(kit, ctx, UPDATE_SKIPPED_EVENT, target.pr);
    if (withdrawn !== null) return withdrawn;
    const { threadKey, payload } = ctx.job;
    const headSha = pull.headSha;
    const asked = payload["headSha"];
    const told = {
      kind: "gate-blocked",
      what: "The branch was not updated from its base.",
    } as const;
    const update: Update = { kit, ctx, target, threadKey, headSha, told };

    if (typeof asked === "string" && asked !== headSha) return headChanged(update, asked, headSha);
    const settings = deps.sync.settingsFor(repo);
    if (settings === null) {
      ctx.log.event(UPDATE_SKIPPED_EVENT, { reason: "repo-not-configured" });
      return { kind: "ignored", reason: "repo-not-configured", summary: "nothing is configured" };
    }
    if (await alreadyShadowed(update)) {
      ctx.log.event(UPDATE_SKIPPED_EVENT, { reason: "already-shadowed" });
      return {
        kind: "ignored",
        reason: "already-shadowed",
        summary: "shadow mode already ran the update of this head",
      };
    }
    const drift = decideBaseDrift({
      behindBase: (await host.prs.mergeability(target.pr)).behindBase,
      policy: settings.policy,
      requireUpToDate: settings.requireUpToDate,
      strategy: "merge",
      at: "gate",
    });
    if (drift.kind !== "update-branch") return idle(update, settings, `drift-${drift.kind}`);
    if (pull.headIsFork) {
      return stop(
        update,
        "fork-head",
        "The head of this pull request is in a fork, and the host never pushes to a fork.",
      );
    }
    const bar = await barred(update, pull);
    if (bar !== null) return bar;

    const checkout = await deps.sync.acquire({
      ...{ pull, headSha, threadKey },
      ...{ jobId: ctx.job.id, signal: ctx.signal },
      onActivity: () => {
        ctx.activity();
      },
    });
    if ("movedTo" in checkout) return headChanged(update, headSha, checkout.movedTo);
    try {
      await ctx.heartbeat();
      const merged = await checkout.mergeBase();
      if (merged.kind === "up-to-date") return await idle(update, settings, "contains-base");
      const conflict = merged.kind === "conflict";
      const question = { threadKey, headSha, step: "update", baseSha: merged.baseSha } as const;
      const governed = await governRound(
        deps,
        { ...question, conflict, ...(conflict ? { planning: true } : {}) },
        ctx.log,
      );
      if (governed.stopped !== null) return governed.stopped;
      if (conflict) {
        ctx.log.event("update.conflict", { head: headSha, base: merged.baseSha });
        return {
          kind: "done",
          reason: "conflict",
          summary: "the base branch does not merge cleanly; nothing was pushed",
          followUps: [stepJob("run.resolve-conflict", threadKey, headSha)],
        };
      }
      return await pushMerge(update, settings, checkout, merged);
    } finally {
      await checkout.release();
    }
  };
}

import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { TransientError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { decideBaseDrift } from "../merge/drift.js";
import { beforePush } from "../merge/queue.js";
import { CLEAN_UPDATE_STEP } from "../limits/roundSteps.js";
import { isOutcome, ownership, TERMINAL_NOTICE_EFFECT } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone, standingRow } from "./effect.js";
import { authorsOf, recordAuthors } from "./fixAuthor.js";
import { agentStepDeps } from "./ports.js";
import type { StepHandler } from "./ports.js";
import { governRound, ownershipLost, stopNotice, stopWith } from "./shared.js";
import { consentStop, openStage } from "./stageKit.js";
import type { StageTarget } from "./stageKit.js";
import { firstStage, stepJob } from "./stages.js";
import type { SyncCheckout, SyncSettings } from "./syncPorts.js";

/**
 * The record of a branch update, keyed by the head it makes:
 * `{ from, base }`. Written before the push, when the commit id is known, so
 * a job that died right after its push finds out what it had done.
 */
export const UPDATE_PUSH_EFFECT = "update-push";
/** The record that shadow mode finished the update of a head, keyed by that head. */
export const UPDATE_SHADOWED_EFFECT = "update-shadowed";
/** The step under which looks at a head that led to no update are counted. */
export const UPDATE_IDLE_STEP = "update-idle";

const EVENT = "update.skipped";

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
    const target = await openStage(kit, ctx, EVENT);
    if (isOutcome(target)) return target;
    const { pull, repo, host } = target;
    const withdrawn = await consentStop(kit, ctx, EVENT, target.pr);
    if (withdrawn !== null) return withdrawn;
    const { threadKey, payload } = ctx.job;
    const headSha = pull.headSha;
    const asked = payload["headSha"];
    const update: Update = { kit, ctx, target, threadKey, headSha };

    if (typeof asked === "string" && asked !== headSha) return headChanged(update, asked, headSha);
    const settings = deps.sync.settingsFor(repo);
    if (settings === null) {
      ctx.log.event(EVENT, { reason: "repo-not-configured" });
      return { kind: "ignored", reason: "repo-not-configured", summary: "nothing is configured" };
    }
    if (
      target.mode === "shadow" &&
      (await isDone(kit, target, shadowKey(update))) &&
      (await isDone(kit, target, terminalKey(update)))
    ) {
      ctx.log.event(EVENT, { reason: "already-shadowed" });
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
    if (await isStacked(update)) return stacked(update);

    const checkout = await deps.sync.acquire({
      ...{ pull, headSha, threadKey },
      ...{ jobId: ctx.job.id, signal: ctx.signal },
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

/** What every part of one update works with. */
interface Update {
  readonly kit: HandlerDeps;
  readonly ctx: HandlerContext;
  readonly target: StageTarget;
  readonly threadKey: string;
  /** The head the update starts from. */
  readonly headSha: string;
}

const shadowKey = ({ threadKey, headSha }: Update) => ({
  ...{ threadKey, kind: UPDATE_SHADOWED_EFFECT },
  ...{ key: headSha, head: headSha },
});

/** Cleared by a trusted retry: then shadow mode may run the head again. */
const terminalKey = (update: Update) => ({ ...shadowKey(update), kind: TERMINAL_NOTICE_EFFECT });

function stop({ threadKey, headSha }: Update, reason: string, why: string): OutcomeWithFollowUps {
  const notice = stopNotice(
    "gate-blocked",
    { threadKey, head: headSha },
    { reason, what: "The branch was not updated from its base.", why },
    ["Merge the base branch into this branch yourself."],
  );
  return stopWith(notice, "the branch was not updated");
}

/**
 * Whether the base of this pull request is the branch of another open one, or
 * another open one is based on this branch. An update would then change what
 * a second pull request shows, and its author did not ask for that. A listing
 * that fails throws: the job is retried and nothing is pushed.
 */
async function isStacked({ target }: Update): Promise<boolean> {
  const { host, pull, repo } = target;
  // A pull request that releases the default branch into another one stacks nothing on it.
  if (pull.baseBranch !== (await host.repo.defaultBranch(repo))) {
    const below = await host.prs.list(repo, { state: "open", headBranch: pull.baseBranch });
    // A branch of the same name in a fork is another branch.
    if (below.some((other) => !other.headIsFork)) return true;
  }
  const above = await host.prs.list(repo, { state: "open", baseBranch: pull.headBranch });
  return above.length > 0;
}

function stacked(update: Update): OutcomeWithFollowUps {
  return stop(
    update,
    "stacked",
    "This pull request is stacked: its base is the branch of another open pull request, or another open one is based on its branch. The host updates neither.",
  );
}

/**
 * The head is no longer the one the update was asked for. When this handler
 * made the new head from it, an earlier attempt got as far as the push: what
 * was left is done now. Otherwise somebody pushed, and the new head starts at
 * the first stage.
 */
async function headChanged(
  update: Update,
  from: string,
  head: string | null,
): Promise<OutcomeWithFollowUps> {
  const { kit, target, threadKey } = update;
  if (head !== null) {
    const key = { threadKey, kind: UPDATE_PUSH_EFFECT, key: head, head };
    const row = await standingRow(kit, target, key);
    if (row?.state === "confirmed" && row.detail?.["from"] === from) return updated(update, head);
  }
  const stage = firstStage(kit.stages(target.repo));
  return {
    kind: "superseded",
    reason: "head-moved",
    summary: "the head moved; nothing was pushed",
    followUps: head === null ? [] : [stepJob(stage, threadKey, head)],
  };
}

/** The update arrived at `head`: it is counted once, and the thread goes to its first stage there. */
async function updated(
  { kit, target, threadKey }: Update,
  head: string,
): Promise<OutcomeWithFollowUps> {
  const { steps } = kit.agentStep;
  const spent = { threadKey, headSha: head, step: CLEAN_UPDATE_STEP };
  if ((await steps.read(spent)) === 0) await steps.spend(spent);
  return {
    kind: "done",
    reason: "branch-updated",
    summary: `the base branch was merged in as ${head.slice(0, 12)}`,
    followUps: [stepJob(firstStage(kit.stages(target.repo)), threadKey, head)],
  };
}

/** There was nothing to update: the gate looks again later, and a person is told when that does not help. */
async function idle(
  update: Update,
  settings: SyncSettings,
  reason: string,
): Promise<OutcomeWithFollowUps> {
  const { kit, ctx, threadKey, headSha } = update;
  ctx.log.event(EVENT, { reason, head: headSha });
  const looks = await kit.agentStep.steps.spend({ threadKey, headSha, step: UPDATE_IDLE_STEP });
  if (looks > settings.maxAttempts) {
    return stop(
      update,
      "update-no-progress",
      "The merge gate keeps asking for an update of this branch, and the host finds nothing it may update.",
    );
  }
  const gate = stepJob("run.merge", threadKey, headSha);
  const availableAt = new Date(ctx.clock.now().getTime() + settings.backoffMs);
  return {
    kind: "done",
    reason,
    summary: "nothing to update; the gate looks again",
    followUps: [{ ...gate, availableAt }],
  };
}

/** Everything between a clean merge and its arrival on the code host. */
async function pushMerge(
  update: Update,
  settings: SyncSettings,
  checkout: SyncCheckout,
  merged: { readonly baseSha: string; readonly head: string },
): Promise<OutcomeWithFollowUps> {
  const { kit, ctx, target, threadKey, headSha } = update;
  const { host, pr } = target;
  // Read again: another pull request may have been stacked on this one since.
  if (await isStacked(update)) return stacked(update);
  const withdrawn = await consentStop(kit, ctx, EVENT, pr);
  if (withdrawn !== null) return withdrawn;
  const grant = await ownership(kit, target.repo);
  if (!grant.allowed || grant.epoch !== target.epoch) throw ownershipLost();
  const fresh = await host.prs.get(pr);
  if (fresh.state !== "open") return headChanged(update, headSha, null);
  if (fresh.headSha !== headSha) return headChanged(update, headSha, fresh.headSha);
  if (host.mergeQueue !== undefined) {
    // The queue tests the pull request together with its base: an update would only throw it out.
    const entry = await host.mergeQueue.entry(pr);
    if (beforePush({ ok: true, value: entry }) !== "push") {
      return idle(update, settings, "in-merge-queue");
    }
  }

  const live = target.mode === "live";
  const detail = { from: headSha, base: merged.baseSha };
  const key = { threadKey, kind: UPDATE_PUSH_EFFECT, key: merged.head, head: merged.head };
  // The merge adds nothing of its own: whoever wrote the head before it wrote this one, and may not review it.
  const agent = agentStepDeps(kit);
  const authors = await authorsOf(agent, threadKey, headSha);
  if (authors.length > 0) await recordAuthors(agent, target, threadKey, merged.head, authors);
  await markDone(kit, target, key, detail);
  const push = await checkout.push(live ? "send" : "dry-run");
  ctx.log.event("update.push", { outcome: push.kind, ...detail });
  switch (push.kind) {
    case "pushed":
      if (!live) throw new Error("a dry-run push reported that it sent commits");
      return updated(update, push.head);
    case "would-push":
      if (live) throw new TransientError("the write mode changed before the push");
      ctx.log.event("effect.would", {
        op: "git.push",
        repo: pr.repo.slug,
        target: threadKey,
        detail,
      });
      if (writeModeOf(host, target.repo) !== "shadow") {
        throw new TransientError("the write mode changed during a dry run");
      }
      // The remote head never moves here: the thread ends at this head, as after a shadow fix.
      await markDone(kit, target, shadowKey(update));
      await markDone(kit, target, terminalKey(update), { reason: "update-shadowed" });
      return {
        kind: "done",
        reason: "update-shadowed",
        summary: "shadow mode: the update passed every check and nothing was pushed",
      };
    case "head-moved":
      return headChanged(update, headSha, push.remoteHead);
    case "unknown":
      // The retry reads the head first and never guesses.
      throw new TransientError("the outcome of the push is unknown");
    case "nothing-to-push":
      throw new Error("a merge commit was made and the push found nothing to send");
    case "refused": {
      const rules = [...new Set(push.violations.map((violation) => violation.rule))];
      const named = rules.map((rule) => rule.replace(/[^a-z-]/gu, "")).join(", ");
      return stop(update, "push-refused", `The host's push policy refused the update (${named}).`);
    }
    case "tampered":
      return stop(
        update,
        "workspace-tampered",
        "The host's git directory changed during the run, so nothing in it was pushed.",
      );
  }
}

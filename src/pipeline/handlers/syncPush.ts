/**
 * What the steps that merge a base branch into a pull request share: who may
 * be updated, the push of the merge commit, its record, and every way it can end.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { TransientError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import type { ConflictTries } from "../limits/conflictTries.js";
import { CLEAN_UPDATE_STEP } from "../limits/roundSteps.js";
import { beforePush } from "../merge/queue.js";
import { ownership, ownershipLost, TERMINAL_NOTICE_EFFECT } from "./common.js";
import { defaultBranchText } from "./defaultBranchText.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone, standingRow } from "./effect.js";
import {
  FIX_PUSH_OUTCOME_EFFECT,
  authorsOf,
  recordAuthors,
  RESOLVE_PUSH_EFFECT,
  UPDATE_PUSH_EFFECT,
} from "./fixAuthor.js";
import { describeHolds, holdsInForce } from "./holds.js";
import { agentStepDeps } from "./ports.js";
import { PUSH_NOT_SENT, notePushOutcome, pushUnlessStopped } from "./pushLeave.js";
import { refusedPush } from "./remoteRefused.js";
import { endOnOff } from "./runWatch.js";
import { stopNotice, stopWith } from "./shared.js";
import { SHARED_BRANCH, sharedHead } from "./sharedHead.js";
import { consentStop } from "./stageKit.js";
import type { StageTarget } from "./stageKit.js";
import { firstStage, stepJob } from "./stages.js";
import type { ConflictCheckout, SyncCheckout, SyncSettings } from "./syncPorts.js";

/** The record that shadow mode finished the update of a head, keyed by that head. */
export const UPDATE_SHADOWED_EFFECT = "update-shadowed";

/** The outcome when shadow mode would have pushed, and nothing about a conflict was lost. */
const SHADOW_WOULD_PUSH = "shadow mode: the update passed every check and nothing was pushed";

/**
 * What to say when what an agent made of a conflict could not be stored.
 * `summary` is the job outcome. `shown` is one line of `hail decisions show`.
 * The keys are the answers of `keepSettled` besides `"kept"`.
 */
export const CONFLICT_NOT_KEPT = {
  "too-large": {
    summary: `${SHADOW_WOULD_PUSH}; what the agent made of the conflict could not be kept, because it is too large`,
    shown: "What the agent made of the conflict could not be kept, because it is too large.",
  },
  failed: {
    summary: `${SHADOW_WOULD_PUSH}; what the agent made of the conflict could not be kept, because it could not be stored`,
    shown: "What the agent made of the conflict could not be kept, because it could not be stored.",
  },
} as const;

/** The step under which looks at a head that led to no update are counted. */
export const UPDATE_IDLE_STEP = "update-idle";
/** Log event of an update job that ended without an update. */
export const UPDATE_SKIPPED_EVENT = "update.skipped";

/** What every part of one update works with. */
export interface Update {
  readonly kit: HandlerDeps;
  readonly ctx: HandlerContext;
  readonly target: StageTarget;
  readonly threadKey: string;
  /** The head the update starts from. */
  readonly headSha: string;
  /** The count of conflict rounds; only the step that settles conflicts has it. */
  readonly tries?: ConflictTries;
}

const shadowKey = ({ threadKey, headSha }: Update) => ({
  ...{ threadKey, kind: UPDATE_SHADOWED_EFFECT },
  ...{ key: headSha, head: headSha },
});

/** Cleared by a trusted retry: then shadow mode may run the head again. */
const terminalKey = (update: Update) => ({ ...shadowKey(update), kind: TERMINAL_NOTICE_EFFECT });

/** Whether shadow mode already ran the update of this head, and no trusted retry asked for another. */
export async function alreadyShadowed(update: Update): Promise<boolean> {
  const { kit, target } = update;
  return (
    target.mode === "shadow" &&
    (await isDone(kit, target, shadowKey(update))) &&
    (await isDone(kit, target, terminalKey(update)))
  );
}

/** One notice that says why the branch was not updated. */
export function stop(
  { threadKey, headSha, target }: Update,
  reason: string,
  why: string,
  actions: readonly string[] = ["Merge the base branch into this branch yourself."],
): OutcomeWithFollowUps {
  const notice = stopNotice(
    "gate-blocked",
    { threadKey, head: headSha, retryTag: target.settings.tags.retry },
    { reason, what: "The branch was not updated from its base.", why },
    actions,
  );
  return endingStep("run.update-branch", stopWith(notice, "the branch was not updated"));
}

/** Tells the merge line with the notice that this step will not get any further at this commit. */
export function endingStep(
  step: "run.update-branch" | "run.resolve-conflict",
  stopped: OutcomeWithFollowUps,
): OutcomeWithFollowUps {
  const followUps = (stopped.followUps ?? []).map((job) => ({
    ...job,
    payload: { ...job.payload, endedStep: step },
  }));
  return { ...stopped, followUps };
}

/** Pull requests by number, at most five of them. */
const numbered = (pulls: readonly PullRequest[]): string =>
  pulls
    .slice(0, 5)
    .map(({ ref }) => String(ref.number))
    .join(", ");

/**
 * Says how this pull request is stacked, or null when it is not. An update
 * would change what a second pull request shows, and its author did not ask
 * for that. A listing that fails throws, and nothing is pushed.
 */
async function stackOf({ target }: Update, pull: PullRequest): Promise<string | null> {
  const { host, repo } = target;
  // A pull request that releases the default branch into another one stacks nothing on it.
  if (pull.baseBranch !== (await host.repo.defaultBranch(repo))) {
    const below = await host.prs.list(repo, { state: "open", headBranch: pull.baseBranch });
    // A branch of the same name in a fork is another branch.
    const parents = below.filter((other) => !other.headIsFork);
    if (parents.length > 0) return `its base is the branch of pull request ${numbered(parents)}`;
  }
  const above = await host.prs.list(repo, { state: "open", baseBranch: pull.headBranch });
  return above.length === 0 ? null : `its branch is the base of pull request ${numbered(above)}`;
}

/**
 * The stop for a pull request on hold, or null. Holds that cannot be read
 * throw. It has the kind and the reason of the gate's own notice, so a hold
 * is told once per head.
 */
export async function onHold(
  update: Update,
  pull: PullRequest,
): Promise<OutcomeWithFollowUps | null> {
  const { kit, target, threadKey } = update;
  const holds = await holdsInForce(kit, target, threadKey, pull);
  if (holds.byCommand.length + holds.inBody.length > 0) {
    const why = "This pull request is on hold.";
    return stop(update, "hold", why, describeHolds(holds, target.settings));
  }
  return null;
}

/**
 * The stop for a pull request nothing may be merged into now, or null: one on
 * hold, one whose own branch others work from, or part of a stack. `pull`
 * must have been read just now; ask before any work and again before the push.
 *
 * Invariant: whatever cannot be read throws, so nothing is pushed on a guess.
 */
export async function barred(
  update: Update,
  pull: PullRequest,
): Promise<OutcomeWithFollowUps | null> {
  const held = await onHold(update, pull);
  if (held !== null) return held;
  const shared = await sharedHead(update.target, pull);
  if (shared !== null) return stop(update, SHARED_BRANCH, shared);
  const how = await stackOf(update, pull);
  if (how === null) return null;
  const why = `This pull request is stacked: ${how}. Hail updates no branch of a stack.`;
  return stop(update, "stacked", why);
}

/**
 * The head is no longer the one the update was asked for. When this step made
 * the new head from it, an earlier attempt got as far as the push: what was
 * left is done now. Otherwise somebody pushed, and the new head starts at the
 * first stage.
 */
export async function headChanged(
  update: Update,
  from: string,
  head: string | null,
): Promise<OutcomeWithFollowUps> {
  const { kit, target, threadKey } = update;
  if (head !== null) {
    for (const kind of [UPDATE_PUSH_EFFECT, RESOLVE_PUSH_EFFECT]) {
      const row = await standingRow(kit, target, { threadKey, kind, key: head, head });
      if (row?.state !== "confirmed" || row.detail?.["from"] !== from) continue;
      const base = row.detail["base"];
      const resolved = kind === RESOLVE_PUSH_EFFECT && typeof base === "string";
      return updated(update, head, resolved ? { headSha: from, baseSha: base } : null);
    }
  }
  const stage = firstStage(kit.stages(target.repo));
  return {
    kind: "superseded",
    reason: "head-moved",
    summary: "the head moved; nothing was pushed",
    followUps: head === null ? [] : [stepJob(stage, threadKey, head)],
  };
}

/**
 * The update arrived at `head`: it is counted once, and the thread goes to its
 * first stage there. `resolved` names the merge whose conflict an agent
 * settled: that try was counted before the agent started, and is over now.
 */
async function updated(
  { kit, target, threadKey, tries }: Update,
  head: string,
  resolved: { readonly headSha: string; readonly baseSha: string } | null,
): Promise<OutcomeWithFollowUps> {
  if (resolved === null) {
    const { steps } = kit.agentStep;
    const spent = { threadKey, headSha: head, step: CLEAN_UPDATE_STEP };
    if ((await steps.read(spent)) === 0) await steps.spend(spent);
  } else {
    await tries?.settled({ threadKey, ...resolved, madeHead: head });
  }
  return {
    kind: "done",
    reason: "branch-updated",
    summary: `the base branch was merged in as ${head.slice(0, 12)}`,
    followUps: [stepJob(firstStage(kit.stages(target.repo)), threadKey, head)],
  };
}

/** There was nothing to update: the gate looks again later, and a person is told when that does not help. */
export async function idle(
  update: Update,
  settings: SyncSettings,
  reason: string,
): Promise<OutcomeWithFollowUps> {
  const { kit, ctx, threadKey, headSha } = update;
  ctx.log.event(UPDATE_SKIPPED_EVENT, { reason, head: headSha });
  const looks = await kit.agentStep.steps.spend({ threadKey, headSha, step: UPDATE_IDLE_STEP });
  if (looks > settings.maxAttempts) {
    return stop(
      update,
      "update-no-progress",
      "The merge gate keeps asking for an update of this branch, and Hail finds nothing it may update.",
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

/** Whether this installation still owns the repository, under the epoch the job began with. */
async function stillOwned({ kit, target }: Update): Promise<void> {
  const grant = await ownership(kit, target.repo);
  if (!grant.allowed || grant.epoch !== target.epoch) throw ownershipLost();
}

/**
 * The last look before the push, and before checks that run code of the pull
 * request: everything that could speak against it is read again. Null when the
 * update may be pushed. The push then inspects the commits. When they are
 * about to leave, consent, an unhandled `off`, holds and whether others work
 * from the branch are read once more.
 *
 * Invariant: whatever cannot be read throws, so an unknown answer pushes nothing.
 */
export async function noLongerWanted(
  update: Update,
  settings: SyncSettings,
): Promise<OutcomeWithFollowUps | null> {
  const { kit, ctx, target, threadKey, headSha } = update;
  const { host, pr, pull } = target;
  const fresh = await host.prs.get(pr);
  if (fresh.state !== "open") return headChanged(update, headSha, null);
  if (fresh.headSha !== headSha) return headChanged(update, headSha, fresh.headSha);
  if (fresh.baseBranch !== pull.baseBranch) {
    // What was merged is a branch the pull request no longer goes to.
    ctx.log.event(UPDATE_SKIPPED_EVENT, { reason: "base-changed", head: headSha });
    return {
      kind: "done",
      reason: "base-changed",
      summary: "the pull request got another base branch; nothing was pushed",
      followUps: [stepJob("run.merge", threadKey, headSha)],
    };
  }
  const bar = await barred(update, fresh);
  if (bar !== null) return bar;
  if (host.mergeQueue !== undefined) {
    // The queue tests the pull request together with its base: an update would only throw it out.
    const entry = await host.mergeQueue.entry(pr);
    if (beforePush({ ok: true, value: entry }) !== "push") {
      return idle(update, settings, "in-merge-queue");
    }
  }
  // Last, because the reads above take time.
  await endOnOff(kit, ctx, target, threadKey);
  const withdrawn = await consentStop(kit, ctx, UPDATE_SKIPPED_EVENT, pr);
  if (withdrawn !== null) return withdrawn;
  await stillOwned(update);
  return null;
}

/**
 * Consent, an unhandled `off`, holds and whether others work from the branch
 * by now, read when a live push is about to leave. The same functions as {@link noLongerWanted}, in the same order.
 * Whatever cannot be read throws, so the push is not sent.
 */
async function leavingLook(update: Update): Promise<OutcomeWithFollowUps | null> {
  const { kit, ctx, target, threadKey } = update;
  const { host, pr } = target;
  const fresh = await host.prs.get(pr);
  const bar = await barred(update, fresh);
  if (bar !== null) return bar;
  await endOnOff(kit, ctx, target, threadKey);
  return consentStop(kit, ctx, UPDATE_SKIPPED_EVENT, pr);
}

/**
 * Everything between a merge commit and its arrival on the code host.
 * `resolvedBy` names the agents that wrote part of it; none for a merge the
 * host made alone.
 */
export async function pushMerge(
  update: Update,
  settings: SyncSettings,
  checkout: Pick<SyncCheckout, "push"> & Partial<Pick<ConflictCheckout, "keepSettled">>,
  merged: { readonly baseSha: string; readonly head: string },
  resolvedBy: readonly string[] = [],
): Promise<OutcomeWithFollowUps> {
  const { kit, ctx, target, threadKey, headSha } = update;
  const { host, pr } = target;
  const unwanted = await noLongerWanted(update, settings);
  if (unwanted !== null) return unwanted;

  const live = target.mode === "live";
  const detail = { from: headSha, base: merged.baseSha };
  const resolved = resolvedBy.length > 0 ? { headSha, baseSha: merged.baseSha } : null;
  const kind = resolved === null ? UPDATE_PUSH_EFFECT : RESOLVE_PUSH_EFFECT;
  const key = { threadKey, kind, key: merged.head, head: merged.head };
  // Whoever wrote the head before it wrote this one too, and may not review it.
  const agent = agentStepDeps(kit);
  const authors = [...(await authorsOf(agent, threadKey, headSha)), ...resolvedBy];
  if (authors.length > 0) {
    await recordAuthors(agent, target, threadKey, merged.head, authors, headSha);
  }
  await markDone(kit, target, key, detail);
  const ended = { ...key, kind: FIX_PUSH_OUTCOME_EFFECT };
  // As for a fix: a push that did not leave must not look like one nobody knows the end of
  // (`headAuthors`). An update the host made alone needs no outcome there.
  const settles = live && resolved !== null;
  const sent = await pushUnlessStopped(
    () => stillOwned(update),
    live,
    () => leavingLook(update),
    () => checkout.push(live ? "send" : "dry-run"),
    () => (settles ? notePushOutcome(kit, target, ended, PUSH_NOT_SENT) : Promise.resolve()),
  );
  if (!sent.sent) return sent.outcome;
  const push = sent.value;
  ctx.log.event("update.push", { outcome: push.kind, ...detail });
  if (settles && push.kind !== "unknown") {
    await notePushOutcome(kit, target, ended, push.kind);
  }
  switch (push.kind) {
    case "pushed":
      if (!live) throw new Error("a dry-run push reported that it sent commits");
      return updated(update, push.head, resolved);
    case "would-push": {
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
      let notKept: keyof typeof CONFLICT_NOT_KEPT | null = null;
      if (resolved !== null) {
        // Nobody can see this commit on the code host, so what the agent wrote is kept here.
        const kept = (await checkout.keepSettled?.()) ?? "failed";
        ctx.log.event("resolve.kept", { outcome: kept, head: merged.head });
        // Stored on the terminal notice, which the story reads. No new column.
        if (kept !== "kept") notKept = kept;
        // The dry run is all that can be confirmed here. First, so that a crash repeats it.
        await update.tries?.settled({ threadKey, ...resolved, madeHead: merged.head });
      }
      // The remote head never moves here: the thread ends at this head, as after a shadow fix.
      await markDone(kit, target, shadowKey(update));
      await markDone(kit, target, terminalKey(update), {
        reason: "update-shadowed",
        ...(notKept === null ? {} : { kept: notKept }),
      });
      return {
        kind: "done",
        reason: "update-shadowed",
        summary: notKept === null ? SHADOW_WOULD_PUSH : CONFLICT_NOT_KEPT[notKept].summary,
      };
    }
    case "remote-refused": {
      const refused = await refusedPush(host, pr, push);
      return refused.kind === "wait"
        ? idle(update, settings, refused.reason)
        : stop(update, refused.reason, refused.why);
    }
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
      return stop(
        update,
        "update-refused",
        `Hail's push policy refused the update (${named}).${defaultBranchText(rules)}`,
      );
    }
    case "tampered":
      return stop(
        update,
        "workspace-tampered",
        "The host's git directory changed during the run, so nothing in it was pushed.",
      );
  }
}

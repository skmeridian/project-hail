/**
 * What the two handlers that merge a base branch into a pull request share:
 * the push of the merge commit, its record, and every way it can end.
 */
import type { OutcomeWithFollowUps } from "../../core/followUps.js";
import { TransientError } from "../../core/types.js";
import type { HandlerContext } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { CLEAN_UPDATE_STEP } from "../limits/roundSteps.js";
import { beforePush } from "../merge/queue.js";
import type { NoticeKind } from "../types.js";
import { ownership, TERMINAL_NOTICE_EFFECT } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone, markDone, standingRow } from "./effect.js";
import { authorsOf, recordAuthors } from "./fixAuthor.js";
import { describeHolds, holdsInForce } from "./holds.js";
import { agentStepDeps } from "./ports.js";
import { ownershipLost, stopNotice, stopWith } from "./shared.js";
import { consentStop } from "./stageKit.js";
import type { StageTarget } from "./stageKit.js";
import { firstStage, stepJob } from "./stages.js";
import type { SyncCheckout, SyncSettings } from "./syncPorts.js";

/**
 * The record of a branch update, keyed by the head it makes:
 * `{ from, base, resolved, note }`, `resolved` true when a model took part. Written before the push, when the commit id is known, so
 * a job that died right after its push finds out what it had done.
 */
export const UPDATE_PUSH_EFFECT = "update-push";
/** The record that shadow mode finished the update of a head, keyed by that head. */
export const UPDATE_SHADOWED_EFFECT = "update-shadowed";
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
  /** How a stop of this handler is told. */
  readonly told: { readonly kind: NoticeKind; readonly what: string };
  /** Host-written sentences about the conflict for every stop from here on: which pull requests collide. */
  readonly about?: string;
}

/** Whether shadow mode already ran the update of this head, and no trusted retry asked for another. */
export async function alreadyShadowed(update: Update): Promise<boolean> {
  const { kit, target } = update;
  return (
    target.mode === "shadow" &&
    (await isDone(kit, target, shadowKey(update))) &&
    (await isDone(kit, target, terminalKey(update)))
  );
}

/** What the record of an update says about its merge commit. */
interface Merge {
  readonly from: string;
  readonly base: string;
  readonly resolved: boolean;
  /** For the status text of the new head: which files conflicted before. */
  readonly note?: string;
}

const shadowKey = ({ threadKey, headSha }: Update) => ({
  ...{ threadKey, kind: UPDATE_SHADOWED_EFFECT },
  ...{ key: headSha, head: headSha },
});

/** Cleared by a trusted retry: then shadow mode may run the head again. */
const terminalKey = (update: Update) => ({ ...shadowKey(update), kind: TERMINAL_NOTICE_EFFECT });

/** One notice that says why the branch was not updated. */
export function stop(
  { threadKey, headSha, told, about }: Update,
  reason: string,
  why: string,
): OutcomeWithFollowUps {
  const notice = stopNotice(
    told.kind,
    { threadKey, head: headSha },
    { reason, what: told.what, why: about === undefined ? why : `${why} ${about}` },
    ["Merge the base branch into this branch yourself."],
  );
  return stopWith(notice, "the branch was not updated");
}

/** Most pull requests named in one sentence. */
const MAX_NAMED = 5;

/** Pull requests as a sentence names them: `pull request 7`, `pull requests 7, 9 and 3 more`. */
export function pullsText(numbers: readonly number[]): string {
  const named = numbers.slice(0, MAX_NAMED).map(String);
  const more = numbers.length - named.length;
  const last = more > 0 ? `${String(more)} more` : named.length > 1 ? named.pop() : undefined;
  const list = named.join(", ");
  return `pull request${numbers.length === 1 ? "" : "s"} ${last === undefined ? list : `${list} and ${last}`}`;
}

/**
 * Says how this pull request is stacked, or null when it is not: its base is
 * the branch of another open one, or another open one is based on its branch.
 * An update would then change what a second pull request shows, and its
 * author did not ask for that. A listing that fails throws: the job is
 * retried and nothing is pushed.
 */
async function stackOf({ target }: Update): Promise<string | null> {
  const { host, pull, repo } = target;
  // A pull request that releases the default branch into another one stacks nothing on it.
  if (pull.baseBranch !== (await host.repo.defaultBranch(repo))) {
    const below = await host.prs.list(repo, { state: "open", headBranch: pull.baseBranch });
    // A branch of the same name in a fork is another branch.
    const parents = below.filter((other) => !other.headIsFork).map(({ ref }) => ref.number);
    if (parents.length > 0) return `its base is the branch of ${pullsText(parents)}`;
  }
  const above = await host.prs.list(repo, { state: "open", baseBranch: pull.headBranch });
  if (above.length === 0) return null;
  const children = above.map(({ ref }) => ref.number);
  return `${pullsText(children)} ${children.length === 1 ? "is" : "are"} based on its branch`;
}

/**
 * The stop for a pull request nothing may be merged into now, or null: one on
 * hold, or part of a stack. `pull` must have been read just now; ask before
 * any work and again before the push.
 *
 * Invariants: holds that cannot be read throw, so nothing is pushed on a
 * guess. A hold is told with the kind and the reason of the gate's own
 * notice, so it is told once per head.
 */
export async function barred(
  update: Update,
  pull: Pick<PullRequest, "body">,
): Promise<OutcomeWithFollowUps | null> {
  const { kit, target, threadKey } = update;
  const holds = await holdsInForce(kit, target, threadKey, pull);
  if (holds.byCommand.length + holds.inBody.length > 0) {
    const ways = describeHolds(holds, target.settings);
    const held = { ...update, told: { ...update.told, kind: "gate-blocked" } } as const;
    return stop(held, "hold", ["This pull request is on hold.", ...ways].join(" "));
  }
  const how = await stackOf(update);
  if (how === null) return null;
  const why = `This pull request is stacked: ${how}. The host updates no branch of a stack.`;
  return stop(update, "stacked", why);
}

/**
 * The head is no longer the one the update was asked for. When this handler
 * made the new head from it, an earlier attempt got as far as the push: what
 * was left is done now. Otherwise somebody pushed, and the new head starts at
 * the first stage.
 */
export async function headChanged(
  update: Update,
  from: string,
  head: string | null,
): Promise<OutcomeWithFollowUps> {
  const { kit, target, threadKey } = update;
  if (head !== null) {
    const key = { threadKey, kind: UPDATE_PUSH_EFFECT, key: head, head };
    const row = await standingRow(kit, target, key);
    const { base, resolved } = row?.detail ?? {};
    if (row?.state === "confirmed" && row.detail?.["from"] === from && typeof base === "string") {
      return updated(update, head, { from, base, resolved: resolved === true });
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
 * The update arrived at `head`, and the thread goes to its first stage there.
 * An update the host made alone is counted here, once. One that needed a
 * model was counted before the model ran, and that it arrived is reported here.
 */
async function updated(
  { kit, target, threadKey }: Update,
  head: string,
  { from, base, resolved }: Merge,
): Promise<OutcomeWithFollowUps> {
  const { steps, sync } = kit.agentStep;
  if (resolved) {
    await sync.tries.settled({ threadKey, headSha: from, baseSha: base, madeHead: head });
  } else {
    const spent = { threadKey, headSha: head, step: CLEAN_UPDATE_STEP };
    if ((await steps.read(spent)) === 0) await steps.spend(spent);
  }
  return {
    kind: "done",
    reason: "branch-updated",
    summary: `the base branch was merged in as ${head.slice(0, 12)}`,
    followUps: [stepJob(firstStage(kit.stages(target.repo)), threadKey, head)],
  };
}

/**
 * What the status text of `head` says about the update that made it, or null.
 * It is part of the host's normal text about that head, never a comment of
 * its own.
 */
export async function updateNote(
  kit: HandlerDeps,
  target: Pick<StageTarget, "host" | "repo">,
  threadKey: string,
  head: string,
): Promise<string | null> {
  const key = { threadKey, kind: UPDATE_PUSH_EFFECT, key: head, head };
  const note = (await standingRow(kit, target, key))?.detail?.["note"];
  return typeof note === "string" ? note : null;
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

/**
 * Whether this update may still be pushed, read again: consent, ownership,
 * the head, holds, a stack and the merge queue. Null when it may. Asked right
 * before the push, and before checks that run the code of the pull request.
 */
export async function noLongerWanted(
  update: Update,
  settings: SyncSettings,
): Promise<OutcomeWithFollowUps | null> {
  const { kit, ctx, target, headSha } = update;
  const { host, pr } = target;
  const withdrawn = await consentStop(kit, ctx, UPDATE_SKIPPED_EVENT, pr);
  if (withdrawn !== null) return withdrawn;
  const grant = await ownership(kit, target.repo);
  if (!grant.allowed || grant.epoch !== target.epoch) throw ownershipLost();
  const fresh = await host.prs.get(pr);
  if (fresh.state !== "open") return headChanged(update, headSha, null);
  if (fresh.headSha !== headSha) return headChanged(update, headSha, fresh.headSha);
  // Read again: a hold may have been placed, or another pull request stacked on this one, since.
  const bar = await barred(update, fresh);
  if (bar !== null) return bar;
  if (host.mergeQueue !== undefined) {
    // The queue tests the pull request together with its base: an update would only throw it out.
    const entry = await host.mergeQueue.entry(pr);
    if (beforePush({ ok: true, value: entry }) !== "push") {
      return idle(update, settings, "in-merge-queue");
    }
  }
  return null;
}

/**
 * Everything between a merge commit and its arrival on the code host.
 * `resolvedBy` names the agents that wrote part of it; none for a merge the
 * host made alone. `note` is for the status text of the new head.
 */
export async function pushMerge(
  update: Update,
  settings: SyncSettings,
  checkout: Pick<SyncCheckout, "push">,
  merged: { readonly baseSha: string; readonly head: string },
  resolvedBy: readonly string[] = [],
  note: string | null = null,
): Promise<OutcomeWithFollowUps> {
  const { kit, ctx, target, threadKey, headSha } = update;
  const { host, pr } = target;
  const unwanted = await noLongerWanted(update, settings);
  if (unwanted !== null) return unwanted;

  const live = target.mode === "live";
  const detail = {
    ...{ from: headSha, base: merged.baseSha, resolved: resolvedBy.length > 0 },
    ...(note === null ? {} : { note }),
  };
  const key = { threadKey, kind: UPDATE_PUSH_EFFECT, key: merged.head, head: merged.head };
  // Whoever wrote the head before it wrote this one too, and may not review it.
  const agent = agentStepDeps(kit);
  const authors = [...(await authorsOf(agent, threadKey, headSha)), ...resolvedBy];
  if (authors.length > 0) await recordAuthors(agent, target, threadKey, merged.head, authors);
  await markDone(kit, target, key, detail);
  const push = await checkout.push(live ? "send" : "dry-run");
  const { from, base, resolved } = detail;
  ctx.log.event("update.push", { outcome: push.kind, from, base, resolved });
  switch (push.kind) {
    case "pushed":
      if (!live) throw new Error("a dry-run push reported that it sent commits");
      return updated(update, push.head, detail);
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
      if (resolved) {
        // The dry run is all that can be confirmed here. The store keeps it as a shadow record,
        // so it clears nothing once the repository is live. First, so a crash repeats it.
        await kit.agentStep.sync.tries.settled({
          ...{ threadKey, headSha: from, baseSha: base, madeHead: merged.head },
        });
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

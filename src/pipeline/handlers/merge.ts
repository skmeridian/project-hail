import { LeaseLostError, RateLimitedError, TransientError, neverLeft } from "../../core/types.js";
import { KILL_SWITCH_REASON, KILL_SWITCH_UNREAD } from "../../core/killSwitch.js";
import type { Handler, HandlerContext, NewJob } from "../../core/types.js";
import { releaseUnsent, writeModeOf } from "../../forge/writeGuard.js";
import { openPush } from "../gate/hostRules.js";
import { planMerge } from "../merge/plan.js";
import { interpretMergeResult, resumeMerge } from "../merge/result.js";
import type { MergeMode, MergePlan, MergeRefusal } from "../merge/types.js";
import { DEFAULT_MAX_COMMENT_CHARS, guardOutbound } from "../outboundGuard.js";
import type { Blocker } from "../types.js";

import { ignore, isOutcome, ownership, ownershipLost, scopeOf, stopJob } from "./common.js";
import type { Scope } from "./common.js";
import { SHADOW_FLAG, liveKeyOf } from "./effect.js";
import { markFinished } from "./finished.js";
import { LOOK_FOR_GATE } from "./gate.js";
import { readGateFacts } from "./gateFacts.js";
import type { GateDeps, GateFacts } from "./gateFacts.js";
import { holdsInForce } from "./holds.js";
import { COMMENT_LOOK_MS, NEW_COMMENTS, readNewComments } from "./newComments.js";
import { entryUnknown, finishMerged, finishShadowed, trackQueue } from "./mergeAfter.js";
import { MERGE_CHANGED_EFFECT, MERGE_WAITED_EFFECT } from "./mergeIo.js";
import { MERGE_EFFECT, MERGE_READ_EFFECT } from "./mergeIo.js";
import { QUEUED_BASE_EFFECT, READY_EFFECT, countIn } from "./mergeIo.js";
import { readAfter, readMergeFacts, sendMerge } from "./mergeIo.js";
import type { Sent } from "./mergeIo.js";
import { QUEUE_POLL_MS, RECHECK_MS, ended, followQueue, later, replan } from "./mergeRun.js";
import { noticeOf, stopNotice, storeMergeState, tell } from "./mergeRun.js";
import type { MergeJob, MergeRun } from "./mergeRun.js";
import { postOnce } from "./post.js";
import { claimUnanswered, entryIdentity, isFollowed } from "./queueEntry.js";
import { isHostFailure, publishes, queueLookMs, showAtQueue } from "./queueCheck.js";
import { takeBackAtQueue, tellOnce } from "./queueCheck.js";
import type { AtQueue } from "./queueCheck.js";
import { QUEUE_CHECK_PENDING } from "./queueBlock.js";
import { followForeign, followsForeign, foreignEntryLeft } from "./queueForeign.js";
import { leaveQueueWhenHeld } from "./queueHold.js";
import { onQueueRemoval } from "./queueElsewhere.js";
import { resumeEviction } from "./queueRerun.js";
import { leaveQueueWhenStopped } from "./queueStop.js";
import { orUndecided, recordDecision, reviewsUsed, UndecidedError } from "./shadowDecision.js";
import { stepJob } from "./stages.js";
import { consentStop, gateMissing, writesOff } from "./stageKit.js";
import type { StageOutcome } from "./stageKit.js";
import { passedOver, tellUncounted } from "./uncounted.js";

const EVENT = "merge.skipped";
/** Confirmation reads allowed before an unconfirmed merge is handed to a person. */
const MAX_READS = 3;
/** A condition of the gate that held when the merge was planned no longer does when its turn comes. */
const FACTS_CHANGED = "facts-changed";
/** Merges of one head that a changed fact may stop before a person is told. */
const MAX_CHANGES = 5;
/** Merges of one head that may wait too long for their turn before a person is told. */
const MAX_WAITS = 5;

/**
 * The facts of the gate. When they cannot be read while Hail follows an entry
 * in a merge queue, the job does not fail: a failing job runs out of attempts,
 * and nobody would look at the entry any more.
 */
async function factsOrFollow(run: MergeJob): Promise<GateFacts | StageOutcome> {
  const { deps, ctx, scope, threadKey, head } = run;
  try {
    return await readGateFacts(deps, ctx, scope);
  } catch (error) {
    if (error instanceof LeaseLostError) throw error;
    const merge = { threadKey, kind: MERGE_EFFECT, key: head, head };
    const row = await deps.effects.get(threadKey, MERGE_EFFECT, await liveKeyOf(deps, merge));
    if (row !== null && isFollowed(row)) {
      return withoutSuccess(run, await entryUnknown(run, row), null);
    }
    if (await followsForeign(run)) return withoutSuccess(run, await entryUnknown(run, null), null);
    throw error;
  }
}

/**
 * The merge executor: the handler of a `run.merge` job that carries the
 * gate's pass (`executeJob`). Thin IO shell over `planMerge`,
 * `interpretMergeResult`, `resumeMerge` and `nextQueueStep`.
 *
 * Invariants:
 * - The merge is planned on facts read in this job, and the SAME predicate
 *   list the gate evaluated is asked again. Right before the write it is
 *   asked a second time, on the head, checks, threads, reviews and external
 *   verdict read again; then ownership, consent and the holds in force are
 *   read, in that order. A read that fails there means no merge.
 * - One merge call per (thread, head): the effect is reserved, marked
 *   attempted under the job's lease, and marked once more when its request
 *   leaves. An attempt without that mark never left and is taken back by the
 *   next job; one whose outcome is unknown
 *   is settled by reading the pull request. It is never sent again: when the
 *   reads run out the attempt stays on record and a person is told.
 * - The call carries the expected head. A head that moved goes back to the
 *   gate and is never a notice.
 * - No call that could reach the code host leaves without that record under
 *   the live key, in shadow mode too: the mode may change at any moment. Why
 *   a shadow plan's key is the live key is said at `MergeRun.rowKey`.
 *   A mode that changed since the plan stops the job, which plans again.
 * - Shadow mode makes the same transitions with every record flagged and
 *   nothing sent, whatever the mode is by the time they are written; once the
 *   repository is live the merge is made for real under a key of its own. `dry-run` logs the plan and records only that the head is finished.
 * - In shadow mode the row of `recordDecision` says how the merge would have
 *   ended, for every ending but a return to the gate, which decides again.
 * - Every ending leaves one state: a queued job, one notice job, or the
 *   merged (or handed over) pull request.
 */
export function mergeHandler(deps: GateDeps): Handler {
  return async (ctx): Promise<StageOutcome> => {
    const { threadKey } = ctx.job;
    const scope = await scopeOf(deps, ctx, EVENT);
    if (isOutcome(scope)) return scope;
    const writes = writeModeOf(scope.host, scope.repo);
    const head = ctx.job.payload["headSha"];
    if (typeof head !== "string" || head === "") {
      return ignore(ctx, EVENT, "head-unknown", "the job names no commit");
    }
    await takeBack(deps, ctx, threadKey, head);
    // Before anything else: an entry already in the merge queue would merge after the stop.
    await claimUnanswered(deps, scope, threadKey, head);
    const stopped = await leaveQueueWhenStopped(deps, ctx, scope, head);
    if (stopped !== null) return withoutSuccess({ deps, ctx, scope, threadKey, head }, stopped);
    if (writes === "off") return writesOff(ctx, EVENT, threadKey, head);
    const outOfQueue = await leaveQueueWhenHeld({ deps, ctx, scope, threadKey, head });
    if (outOfQueue !== null) {
      return withoutSuccess({ deps, ctx, scope, threadKey, head }, outOfQueue);
    }
    return orUndecided({ deps, ctx, scope, threadKey, head }, () =>
      mergeHead(deps, ctx, scope, head, writes),
    );
  };
}

/**
 * Takes back an attempt of an earlier job whose request never left, for
 * example because that job had lost its claim and could write nothing any
 * more. The merge is then planned anew. An attempt that left, or that does
 * not say, stays and is settled by reading.
 */
async function takeBack(
  { effects }: GateDeps,
  { log, lease }: HandlerContext,
  threadKey: string,
  head: string,
): Promise<void> {
  const key = await liveKeyOf({ effects }, { threadKey, kind: MERGE_EFFECT, key: head });
  if (!neverLeft(await effects.get(threadKey, MERGE_EFFECT, key))) return;
  if (await effects.takeBackNeverLeft(threadKey, MERGE_EFFECT, key, lease)) {
    await effects.clearHead(threadKey, MERGE_READ_EFFECT, head);
    log.event("merge.attempt-taken-back", { head });
  }
}

/**
 * Ends a look that a stop or a hold decided, or that could not read the facts (`facts` null). Where
 * the entry is still in the queue, Hail's own success on the queue's commit goes back to pending
 * when it must (`takeBackAtQueue`).
 *
 * Invariants:
 * - A failure of that never costs the job that follows the entry, which tries again; without such
 *   a job this one is retried.
 * - While a success stands, somebody looks at the entry again. Whoever ended the look tells people.
 */
async function withoutSuccess(
  look: MergeJob,
  outcome: StageOutcome,
  facts?: null,
): Promise<StageOutcome> {
  const followed = (outcome.followUps ?? []).length > 0;
  try {
    const { success, behind } = await takeBackAtQueue(look, facts);
    return withJobs(outcome, [...(success && !followed ? [watchQueue(look)] : []), ...behind]);
  } catch (error) {
    if (!isHostFailure(error) || !followed) throw error;
    look.ctx.log.event("checks.queue-unread", { repo: look.scope.repo.slug, reason: "stopped" });
    return outcome;
  }
}

/** The outcome with `jobs` before its own follow-ups. */
function withJobs(outcome: StageOutcome, jobs: readonly NewJob[]): StageOutcome {
  return jobs.length === 0
    ? outcome
    : { ...outcome, followUps: [...jobs, ...(outcome.followUps ?? [])] };
}

/** The jobs of comments whose event is late or got lost. A queued entry has no gate that would queue them. */
function lostComments({ newComments }: GateFacts): readonly NewJob[] {
  return newComments?.jobs ?? [];
}

/** The usual look at an entry in the queue. One that the gate asked for stays one. */
function watchQueue({ deps, ctx, threadKey, head }: MergeJob, ms = QUEUE_POLL_MS): NewJob {
  const job = followQueue(deps, threadKey, head, ms);
  return isForGate(ctx) ? { ...job, payload: { ...job.payload, [LOOK_FOR_GATE]: true } } : job;
}

const isForGate = ({ job }: Pick<HandlerContext, "job">): boolean =>
  job.payload[LOOK_FOR_GATE] === true;

/** Plans the merge of `head` and carries it out. */
async function mergeHead(
  deps: GateDeps,
  ctx: HandlerContext,
  scope: Scope,
  head: string,
  writes: "live" | "shadow",
): Promise<StageOutcome> {
  const { threadKey } = ctx.job;
  // Every fact is read in this job, and the gate (its rule predicates included) is rebuilt from them.
  const fresh = await factsOrFollow({ deps, ctx, scope, threadKey, head });
  if ("kind" in fresh) return fresh;
  const setup = deps.gateFor(scope.repo, fresh.rules);
  if (setup === null) return gateMissing(ctx, EVENT, threadKey, head, scope.settings.tags.retry);
  const key = { threadKey, kind: MERGE_EFFECT, key: head, head };
  const liveKey = await liveKeyOf(deps, key);
  const open = (await deps.effects.get(threadKey, MERGE_EFFECT, liveKey))?.state === "attempted";
  // An open attempt is settled in either mode. Otherwise shadow uses the plain key, which is the
  // live key too unless a held-back row stands there, and then nothing is called.
  const rowKey = writes === "shadow" && !open ? head : liveKey;
  const run: MergeRun = { deps, ctx, scope, setup, threadKey, head, rowKey };

  const row = await deps.effects.get(threadKey, MERGE_EFFECT, rowKey);
  const { mode } = setup.merge;
  switch (resumeMerge(row?.state ?? "absent")) {
    case "done": {
      const state = row?.detail?.["state"];
      if (row?.detail?.[SHADOW_FLAG] === true) {
        // The gate passed this head again, or the worker died before it recorded the first time.
        const open = openPush(fresh.inputs.checks.hostRules);
        if (open !== null) return leftOpen(run, mode, open, fresh);
        await recordDecision(run, { ...reviewsUsed(fresh.snapshot), outcome: "would-merge" });
        return finishShadowed(run, "merge-already-done");
      }
      if (state === "merged") return finishMerged(run, "merge-already-done");
      if (state === "requested" && row?.detail?.["mode"] === "queue") {
        const shown = await showAtQueue(run, fresh);
        const outcome = await trackQueue(
          run,
          () => settle(run, "queue", { kind: "unknown" }),
          queueLookMs(scope, shown),
        );
        return withJobs(outcome, [...lostComments(fresh), ...shown.told, ...shown.behind]);
      }
      const evicted = state === "evicted" ? row?.detail : undefined;
      if (evicted?.["waitingSince"] !== undefined || evicted?.["why"] !== undefined) {
        return resumeEviction(run, evicted, () => settle(run, "queue", { kind: "unknown" }));
      }
      return ended("merge-already-done", "this head was already handled");
    }
    case "confirm-by-read":
      // An earlier job sent the call and never learned the answer: read, do not call again.
      return settle(run, mode, { kind: "unknown" });
    case "plan":
      break;
  }

  const left = await foreignEntryLeft(run, fresh);
  if (left !== null) return left;
  await tellPassedOver(run, fresh);
  const plan = await decide(run, fresh);
  if (plan.kind !== "plan") return plan;
  if (plan.mode === "dry-run") {
    ctx.log.event("effect.would", { effect: MERGE_EFFECT, head, strategy: plan.strategy });
    await recordDecision(run, {
      ...reviewsUsed(fresh.snapshot),
      ...onlyIf("merge-mode", "dry-run"),
    });
    await markFinished(deps, scope, threadKey, head);
    return ended("merge-dry-run", "dry run: the merge was planned and not sent");
  }
  if (plan.mode === "manual") {
    const last = await lastLook(run, fresh);
    if (last.kind !== "plan") return last;
    const elsewhere = await onQueueRemoval(run, last);
    if (elsewhere !== null) return elsewhere;
    await recordDecision(run, {
      ...reviewsUsed(fresh.snapshot),
      ...onlyIf("merge-mode", "manual"),
    });
    return markReady(run, last, fresh);
  }

  // In shadow mode too: until the answer is in, nobody knows that the call was not a real one.
  const held = await deps.effects.reserve(threadKey, MERGE_EFFECT, rowKey, head);
  if (!held.reserved && held.existing.state !== "reserved") {
    throw new TransientError("the merge of this head is being settled by another job");
  }
  const last = await lastLook(run, fresh);
  if (last.kind !== "plan") {
    await deps.effects.release(threadKey, MERGE_EFFECT, rowKey, false, ctx.lease);
    return last;
  }
  if (last.mode === "queue") {
    // Before the request, so an entry whose answer got lost has it too. The queue's hold check reads it.
    await deps.effects.reserve(threadKey, QUEUED_BASE_EFFECT, head, head);
    await deps.effects.confirm(threadKey, QUEUED_BASE_EFFECT, head, { branch: last.baseBranch });
  }
  // Fenced by the lease. A row left `reserved` was never sent, so the next holder plans again.
  if (!(await deps.effects.markAttempted(threadKey, MERGE_EFFECT, rowKey, ctx.lease, true))) {
    throw new LeaseLostError();
  }
  const sent = await sendMerge(
    ...([deps, scope, last, writes, () => lookAgain(run, last, fresh)] as const),
    () => deps.effects.markLeaving(threadKey, MERGE_EFFECT, rowKey, ctx.lease),
  );
  if (sent.kind !== "held-back") return settle(run, last.mode, sent);
  return shadowMerged(run, last, fresh);
}

/** A merge that waits for one more thing, which is no fault of the pull request. */
const onlyIf = (condition: string, reason: string) => ({
  outcome: "would-merge-if" as const,
  onlyIf: [{ condition, reason }],
});

/**
 * Tells people about the reviews that the merge passes over. Asked after every
 * read of the facts, because one may arrive at any time: people are told
 * before the merge, or nothing is merged.
 */
function tellPassedOver(run: MergeRun, facts: GateFacts): Promise<void> {
  return tellUncounted(run.deps, run.ctx, run.scope, run.threadKey, passedOver(facts));
}

/** Plans the merge on `gateFacts`, or returns the outcome that ends the job because it may not be made. */
async function decide(run: MergeRun, gateFacts: GateFacts): Promise<MergePlan | StageOutcome> {
  const { deps, scope, setup, threadKey, head } = run;
  const facts = await readMergeFacts(deps, scope, setup, threadKey, head, gateFacts);
  if (facts.pr.ok && facts.pr.value.state === "open" && facts.pr.value.headSha !== head) {
    return replan(run, facts.pr.value.headSha, "head-moved");
  }
  const plan = planMerge(facts, setup.merge, setup.capabilities, deps.clock.now());
  if (plan.kind === "plan") {
    const open = openPush(gateFacts.inputs.checks.hostRules);
    return open === null ? plan : leftOpen(run, plan.mode, open, gateFacts);
  }
  return refused(run, plan, facts.eligibility.result.kind === "blocked", gateFacts);
}

/**
 * Ends the job at a condition of the gate that shadow mode left open: every
 * other one holds, and nobody can know this one. No plan leaves here, so
 * nothing is sent, held back or recorded as a merge.
 *
 * Where the repository is no longer in shadow mode the facts were read for
 * another one, and the gate looks again.
 */
async function leftOpen(
  run: MergeRun,
  mergeMode: MergeMode,
  open: Pick<Blocker, "predicate" | "reason">,
  { snapshot }: GateFacts,
): Promise<StageOutcome> {
  const { reason, predicate: condition } = open;
  if (writeModeOf(run.scope.host, run.scope.repo) !== "shadow") {
    return replan(run, run.head, reason, RECHECK_MS);
  }
  const byHand = mergeMode === "manual" || mergeMode === "dry-run";
  await recordDecision(run, {
    ...reviewsUsed(snapshot),
    outcome: "would-merge-if",
    onlyIf: [
      { condition, reason },
      ...(byHand ? [{ condition: "merge-mode", reason: mergeMode }] : []),
    ],
  });
  return ended(reason, "shadow mode: one condition stays open; nothing was sent");
}

/**
 * The last reads before the write. The pull request's facts are read again
 * and judged by the gate's own predicate list; then that this installation
 * still owns the repository under the epoch the job started with; then, last
 * of all, consent and the holds in force, by command and in a description
 * read once more. This covers every mode: a merge, a place in the queue and
 * the comment that hands the pull request to a person. All of it is asked
 * once more when the turn of the write comes (`lookAgain`).
 *
 * Invariant: fails closed. What cannot be read is refused or waited for as
 * the gate would, or throws and the job is retried; nothing is sent. The
 * write may go out only for a returned plan.
 */
async function lastLook(run: MergeRun, earlier: GateFacts): Promise<MergePlan | StageOutcome> {
  const { deps, ctx, scope, head } = run;
  const facts = await readGateFacts(deps, ctx, scope, earlier);
  const baseOf = ({ snapshot: { pr } }: GateFacts) => (pr.ok ? pr.value.baseBranch : null);
  const now = baseOf(facts);
  // Pointed at another branch since the plan. The rules were composed for the files and scans of
  // the change into the earlier one, so the gate has to judge this one from the start.
  if (now !== null && now !== baseOf(earlier)) return replan(run, head, "base-changed");
  const plan = await decide(run, facts);
  if (plan.kind !== "plan") return plan;
  await tellPassedOver(run, facts);
  return (await finalReads(run, now)) ?? plan;
}

/**
 * The same questions once more when the write's turn comes, because it may
 * have waited behind others: the final reads, and beside them every fact of
 * the gate. Answers null when the write may go. A condition that no longer
 * holds sends the head back to the gate, which owns what is said about it.
 * Each look is logged with its result and how long it took.
 */
async function lookAgain(
  run: MergeRun,
  plan: MergePlan,
  earlier: GateFacts,
): Promise<StageOutcome | null> {
  const { clock } = run.deps;
  const from = clock.now().getTime();
  let result = "failed";
  try {
    const stop = await askAgain(run, plan, earlier);
    result = stop?.reason ?? "holds";
    return stop;
  } finally {
    // Also when it took longer than it may: the log shows by how much.
    const ms = clock.now().getTime() - from;
    run.ctx.log.event("merge.last-look", { head: run.head, result, ms });
  }
}

async function askAgain(
  run: MergeRun,
  plan: MergePlan,
  earlier: GateFacts,
): Promise<StageOutcome | null> {
  await stillOwned(run);
  const [stop, change] = await Promise.all([
    finalReads(run, plan.baseBranch),
    changedSince(run, plan, earlier),
  ]);
  if (stop !== null) return stop;
  if (change !== null) return changedAtTurn(run, change);
  // Again after those reads, which may take long.
  await stillOwned(run);
  return null;
}

/** What speaks against the merge now that did not when it was planned. */
interface Change {
  /** The stable code of the condition. */
  readonly reason: string;
  /** Nothing says no; something is not known yet, such as a check that runs again. */
  readonly pending: boolean;
}

/**
 * Judges the facts, read now, as the plan was judged. Null when they still give
 * the same plan. The decisions are compared and not the facts, so what Hail
 * wrote itself, or a comment that decides nothing, is no change.
 */
async function changedSince(
  run: MergeRun,
  plan: MergePlan,
  earlier: GateFacts,
): Promise<Change | null> {
  const { deps, ctx, scope, setup, threadKey, head } = run;
  const now = await readGateFacts(deps, ctx, scope, earlier);
  const facts = await readMergeFacts(deps, scope, setup, threadKey, head, now);
  const again = planMerge(facts, setup.merge, setup.capabilities, deps.clock.now());
  if (again.kind !== "plan") return { reason: again.reason, pending: again.stop === "wait" };
  if (again.mode !== plan.mode) return { reason: "merge-mode", pending: false };
  const open = openPush(now.inputs.checks.hostRules);
  return open === null ? null : { reason: open.reason, pending: false };
}

/**
 * Sends the head back to the gate because of `change`. The first time at once,
 * then a minute later each time, and what is only pending waits a minute more.
 * Out of tries, the one notice names what kept changing, and only a person's
 * `retry` or a new commit starts the count again.
 */
async function changedAtTurn(run: MergeRun, change: Change): Promise<StageOutcome> {
  const { deps, ctx, threadKey, head } = run;
  const { reason, pending } = change;
  const kind = MERGE_CHANGED_EFFECT;
  const times = countIn(await deps.effects.get(threadKey, kind, head), "times") + 1;
  await deps.effects.reserve(threadKey, kind, head, head);
  await deps.effects.confirm(threadKey, kind, head, { times });
  ctx.log.event("merge.changed", { head, reason, times });
  if (times < MAX_CHANGES) {
    return replan(run, head, FACTS_CHANGED, (pending ? times : times - 1) * RECHECK_MS);
  }
  return ended("facts-changed-often", "a condition changed right before the merge each time", [
    tell(
      run,
      "facts-changed-often",
      `Every condition held, but ${String(MAX_CHANGES)} times one of them no longer did when the merge was about to be sent. The last time it was \`${reason}\`. Nothing was sent.`,
      [
        `Look at what keeps changing. When it is settled, comment \`${run.scope.settings.tags.retry}\`, or merge by hand.`,
      ],
    ),
  ]);
}

/** Throws when the repository is not this installation's any more, or was given back to it since. */
async function stillOwned({ deps, scope }: MergeRun): Promise<void> {
  const grant = await ownership(deps, scope.repo);
  // Nothing was sent. A row that is still `reserved` lets the owner's job plan again.
  if (!grant.allowed || grant.epoch !== scope.epoch) throw ownershipLost();
}

/**
 * The end of the last look, and what is asked again right before the request
 * leaves: ownership, the kill switch, consent with the full stop, the base
 * branch, the holds and new comments. Answers null when the merge may go. It must send nothing: a
 * write in here would wait for the one it is asked for.
 */
async function finalReads(run: MergeRun, base: string | null): Promise<StageOutcome | null> {
  const { deps, ctx, scope, threadKey, head } = run;
  await stillOwned(run);
  // The gate owns what is said about the switch.
  if (await deps.facts.killSwitch()) return replan(run, head, KILL_SWITCH_REASON);
  const withheld = await consentStop(deps, ctx, EVENT, scope.pr);
  if (withheld !== null) return withheld;
  // The description is read again for this: a hold may have been written since the facts were read.
  // The comments too, once for both: a command that nobody handled yet must not be overtaken.
  const pull = await scope.host.prs.get(scope.pr);
  // Pointed at another branch since the gate looked: no merge into a branch nobody judged.
  if (pull.baseBranch !== base) return replan(run, head, "base-changed");
  const comments = await scope.host.comments.list({ kind: "pr", ...scope.pr });
  const holds = await holdsInForce(deps, scope, threadKey, pull, Promise.resolve(comments));
  // The gate owns the notice of a hold, so the head goes back to it.
  if (holds.byCommand.length + holds.inBody.length > 0) return replan(run, head, "hold");
  const news = await readNewComments(deps, scope, threadKey, head, comments);
  return news.waits ? replan(run, head, NEW_COMMENTS) : null;
}

/**
 * Shadow mode held the call back: the state moves as if it had been sent.
 *
 * Invariant: the attempt becomes a flagged row in one write, whatever the
 * mode is by now, because what the plan held back was not a merge. When the
 * mode has changed, the job plans again and merges for real.
 */
async function shadowMerged(
  run: MergeRun,
  plan: MergePlan,
  { snapshot }: GateFacts,
): Promise<StageOutcome> {
  // No queue entry exists to follow, so a shadow enqueue ends where the queue would have: merged.
  const detail = { mode: plan.mode, state: "merged", [SHADOW_FLAG]: true };
  await run.deps.effects.confirm(run.threadKey, MERGE_EFFECT, run.rowKey, detail);
  await recordDecision(run, { ...reviewsUsed(snapshot), outcome: "would-merge" });
  return finishShadowed(run, "merge-shadowed");
}

/** Thrown inside a post that the look right before it stopped. */
class NotReadyError extends Error {
  constructor(readonly outcome: StageOutcome) {
    super("the pull request is not ready any more");
    this.name = "NotReadyError";
  }
}

/** The wait for the merger that acts on Hail's check (`checks.publish.clear`). */
const MERGED_ELSEWHERE = "merged-elsewhere";
/** How often Hail looks at a pull request that somebody else is to merge. */
const ELSEWHERE_LOOK_MS = 10 * 60_000;

/**
 * `manual` mode: one comment says the pull request is ready; a person merges.
 *
 * Where another program merges on Hail's word (`checks.publish.clear`), Hail
 * keeps looking: the base branch may move on and conflict before that program
 * comes to it. The gate decides at each look, as it did before the comment.
 */
async function markReady(
  run: MergeRun,
  plan: MergePlan,
  earlier: GateFacts,
): Promise<StageOutcome> {
  const { deps, ctx, scope, threadKey, head } = run;
  const marker = `<!-- ${scope.settings.markerNamespace ?? "hail"}: merge-ready head=${head} -->`;
  const text = `Every merge condition holds at \`${head.slice(0, 12)}\`. This pull request is ready for a person to merge.`;
  const result = await postOnce(deps, ctx, scope, {
    threadKey,
    effectKind: READY_EFFECT,
    effectKey: head,
    head,
    body: guardOutbound(`${text}\n\n${marker}`, {
      origin: "host",
      maxChars: DEFAULT_MAX_COMMENT_CHARS,
      commandTags: Object.values(scope.settings.tags),
    }).text,
    isThisPost: (comment) => comment.body.includes(marker),
    wanted: async () => {
      const stop = await lookAgain(run, plan, earlier);
      if (stop !== null) throw new NotReadyError(stop);
    },
  }).catch((error: unknown) => {
    if (error instanceof NotReadyError) return error;
    throw error;
  });
  if (result instanceof NotReadyError) return result.outcome;
  if (result === "not-owned") throw ownershipLost();
  if (result === "no-consent") {
    return ignore(ctx, EVENT, result, "the pull request was not marked ready");
  }
  if (result === "posted") {
    deps.metrics.inc("hail_merges_total", { mode: "manual", result: "requested" });
  }
  if (scope.settings.clearCheck === undefined || writeModeOf(scope.host, scope.repo) !== "live") {
    return ended("merge-marked-ready", "a person merges this pull request");
  }
  const { kind, payload } = stepJob("run.merge", threadKey, head);
  const until = new Date(deps.clock.now().getTime() + ELSEWHERE_LOOK_MS);
  const triggers = ["command", "push", "checks", "review", "manual"] as const;
  await deps.waits.wait(threadKey, head, MERGED_ELSEWHERE, triggers, until, {
    onExpiry: "resume",
    followUp: { kind, payload },
  });
  return ended("merge-marked-ready", "somebody else merges it; Hail looks again meanwhile");
}

/** What there is to settle: every answer but the held-back call of shadow mode. */
type Answer = Exclude<Sent, { kind: "held-back" }>;

/** Works out what the call did from a fresh read, and moves the effect record accordingly. */
async function settle(run: MergeRun, planned: MergeMode, call: Answer): Promise<StageOutcome> {
  const { deps, ctx, threadKey, head, rowKey } = run;
  const mode = planned === "dry-run" || planned === "manual" ? "direct" : planned;
  // The next holder may have taken the row over and sent its own request, so nothing goes without the claim.
  const release = async (): Promise<void> => {
    if (!(await deps.effects.release(threadKey, MERGE_EFFECT, rowKey, true, ctx.lease))) return;
    await deps.effects.clearHead(threadKey, MERGE_READ_EFFECT, head);
  };
  if (call.kind === "not-held") {
    // Nothing was sent. The next holder reads the row, so it goes only while the job is still ours.
    await releaseUnsent(deps.effects, { threadKey, kind: MERGE_EFFECT, key: rowKey }, ctx.lease);
    throw call.error;
  }
  if (call.kind === "mode-changed") {
    // Nothing was sent: plan again in the mode that holds now.
    await release();
    throw new TransientError("the write mode changed before the merge was sent");
  }
  if (call.kind === "waited" || call.kind === "stopped" || call.kind === "unread") {
    await release();
    ctx.log.event("merge.not-sent", { head, mode, reason: call.kind });
    if (call.kind === "unread") throw call.error;
    return call.kind === "stopped" ? call.outcome : waitedTooLong(run);
  }
  const reads = countIn(await deps.effects.get(threadKey, MERGE_READ_EFFECT, rowKey), "reads");
  const after = await readAfter(run.scope);
  const outcome = interpretMergeResult(
    { expectedHead: head, mode, readsDone: reads, maxReads: MAX_READS },
    call,
    after,
  );
  ctx.log.event("merge.result", { head, mode, result: outcome.kind });
  deps.metrics.inc("hail_merges_total", { mode, result: outcome.kind });
  switch (outcome.kind) {
    case "merged":
      await storeMergeState(run, mode, "merged");
      return finishMerged(run);
    case "requested":
      await storeMergeState(run, mode, "requested", {
        enqueuedAt: deps.clock.now().toISOString(),
        absent: 0,
        ...(mode === "queue" ? await entryIdentity(deps, run.scope) : {}),
      });
      return ended(
        `merge-${outcome.what}`,
        `the merge was requested (${outcome.what})`,
        outcome.what === "enqueued"
          ? [followQueue(deps, threadKey, head, queueLookMs(run.scope))]
          : [],
      );
    case "unconfirmed":
      await deps.effects.reserve(threadKey, MERGE_READ_EFFECT, rowKey, head);
      await deps.effects.confirm(threadKey, MERGE_READ_EFFECT, rowKey, { reads: reads + 1 });
      return ended("merge-unconfirmed", `not confirmed yet (${outcome.reason})`, [
        later(run, RECHECK_MS),
      ]);
    case "merged-other-head":
      await storeMergeState(run, mode, "other-head");
      return ended("merged-other-head", "merged at another commit", [
        tell(
          run,
          "merged-other-head",
          "The pull request was merged at a commit Hail did not evaluate.",
          ["Review the commit that was merged."],
        ),
      ]);
    case "not-merged":
      break;
  }
  if (outcome.reason === "merge-unconfirmed" || outcome.reason === "merge-outcome-unknown") {
    // Quiet reads are no proof. The attempt stays on record, so this head is never sent again.
    return ended(outcome.reason, "the merge could not be confirmed", [
      tell(
        run,
        outcome.reason,
        "Hail asked the code host to merge and could not establish whether it did. It does not ask twice.",
        ["Look at the pull request: merge it by hand if it is still open, or push a new commit."],
      ),
    ]);
  }
  // A definite answer, or a read that proves it: nothing was merged for this head.
  await release();
  if (outcome.reason === "rate-limited" && call.kind === "rate-limited" && call.retryAt) {
    throw new RateLimitedError("merge: rate limited", call.retryAt);
  }
  if (outcome.stop === "retry") throw new TransientError(`merge: ${outcome.reason}`);
  if (outcome.reason === "head-moved") {
    // Without a readable new head the gate looks again a little later and reads it itself.
    const now = after.ok ? after.value.headSha : head;
    return replan(run, now, "head-moved", now === head ? RECHECK_MS : 0);
  }
  if (outcome.stop === "route" && outcome.routeTo !== undefined) {
    return ended(outcome.reason, `routed to ${outcome.routeTo}`, [
      stepJob(outcome.routeTo, threadKey, head),
    ]);
  }
  if (!outcome.notify) {
    return { kind: "ignored", reason: outcome.reason, summary: "nothing to merge" };
  }
  return ended(outcome.reason, "the code host did not merge", [
    tell(run, outcome.reason, "The code host refused to merge the pull request.", [
      `Check the merge requirements on the code host, or merge by hand. When they hold, comment \`${run.scope.settings.tags.retry}\`.`,
    ]),
  ]);
}

/**
 * The merge was not sent, because its turn came too late. The gate looks again
 * a little later, when fewer writes may be waiting. Out of tries, the one
 * notice says so, and only a person's `retry` starts the count again.
 */
async function waitedTooLong(run: MergeRun): Promise<StageOutcome> {
  const { deps, threadKey, head } = run;
  const waits = countIn(await deps.effects.get(threadKey, MERGE_WAITED_EFFECT, head), "waits") + 1;
  await deps.effects.reserve(threadKey, MERGE_WAITED_EFFECT, head, head);
  await deps.effects.confirm(threadKey, MERGE_WAITED_EFFECT, head, { waits });
  if (waits < MAX_WAITS) return replan(run, head, "merge-waited", RECHECK_MS);
  return ended("merge-waited-often", "the merge waited too long each time", [
    tell(
      run,
      "merge-waited-often",
      `The merge had to wait too long behind other requests of the same account, ${String(MAX_WAITS)} times. Nothing was sent.`,
      [
        `Merge by hand, or comment \`${run.scope.settings.tags.retry}\` when there is less to do.`,
        "If it happens often, set a shorter `pacing.write_spacing` for this code host.",
      ],
    ),
  ]);
}

/**
 * Carries out a refusal of the plan. What the gate itself blocks goes back
 * to the gate, which owns routing, the loop governor and the one record of
 * when a wait began, so a wait's expiry has a single source. What only the
 * merge knows (the operator's stop, windows, the queue) is handled here, and
 * every such refusal carries its notice.
 */
async function refused(
  run: MergeRun,
  refusal: MergeRefusal,
  byGate: boolean,
  facts: GateFacts,
): Promise<StageOutcome> {
  const { reason, stop } = refusal;
  run.ctx.log.event("gate.blocked", { head: run.head, reason, stop, at: "merge" });
  if (reason === "already-queued") {
    const shown = await showAtQueue(run, facts);
    const next = await followForeign(run, reason, queueLookMs(run.scope, shown));
    return withJobs(next, [...lostComments(facts), ...shown.told, ...shown.behind]);
  }
  const shown = await takeBackAtQueue(run, facts);
  const outcome = await refusedAt(run, refusal, byGate, facts, shown);
  // Where something is in the way, the notice about that is part of the outcome.
  return withJobs(outcome, [...(shown.blocked ? [] : shown.told), ...shown.behind]);
}

/** {@link refused}, after the look at Hail's own check in the queue. */
async function refusedAt(
  run: MergeRun,
  refusal: MergeRefusal,
  byGate: boolean,
  facts: GateFacts,
  shown: AtQueue,
): Promise<StageOutcome> {
  const { snapshot } = facts;
  const { reason, stop, notice, retryAt, predicate } = refusal;
  const { blocked, unheard, off, success, explained, told } = shown;
  // While a success stands somebody looks whether it must go, also when Hail does nothing else here.
  const watch = success ? [watchQueue(run)] : [];
  const { pr } = snapshot;
  const queued = pr.ok && pr.value.inMergeQueue === true;
  // Still open and somebody else requested the auto-merge. The other skips (closed, no consent) can be undone.
  const armed = reason === "already-armed";
  // In a queue that waits for Hail's check it is not over, whatever the check says now.
  const follows = armed && (success || (queued && publishes(run.scope)));
  if (armed && !follows) await markFinished(run.deps, run.scope, run.threadKey, run.head);
  if (stop === "skip" && !(follows && blocked)) {
    const next = follows ? [watchQueue(run, queueLookMs(run.scope, shown))] : watch;
    return {
      ...{ kind: "ignored", reason, summary: "nothing to merge" },
      ...(next.length === 0 ? {} : { followUps: next }),
    };
  }
  const said = noticeOf(
    run,
    notice ??
      stopNotice(run, reason, "A merge condition does not hold.", [
        `Resolve the condition. Then comment \`${run.scope.settings.tags.retry}\`.`,
      ]),
  );
  if (blocked) {
    // The entry waits for Hail's check, and is looked at until nothing is in the way. A request for
    // changes and an open thread have a notice of their own. Otherwise the gate's stands, for a hold; an operator's stop is not told on every pull request, and after an `off` nothing is.
    const gates = !explained && !off && stop === "refuse" && reason !== KILL_SWITCH_REASON;
    return ended(QUEUE_CHECK_PENDING, "in the merge queue, with something in the way", [
      ...lostComments(facts),
      ...(gates ? await tellOnce(run, said) : told),
      watchQueue(run, RECHECK_MS),
    ]);
  }
  if (stop === "retry") {
    if (success) return ended(reason, "could not be read just now", [watchQueue(run, RECHECK_MS)]);
    // Out of tries, the notice names the switch that could not be read.
    const spent = predicate === KILL_SWITCH_REASON ? { spentReason: KILL_SWITCH_UNREAD } : {};
    throw new UndecidedError(`merge: ${reason}`, { condition: predicate, reason }, spent);
  }
  if (byGate && isForGate(run.ctx)) {
    // The gate knows already: its wait or its notice stands, and only the entry is looked at.
    return ended(reason, "the gate does not pass; only the merge queue was looked at", [
      ...lostComments(facts),
      ...(queued ? [watchQueue(run, queueLookMs(run.scope, shown))] : watch),
    ]);
  }
  if (byGate) {
    const again = replan(run, run.head, reason, unheard ? COMMENT_LOOK_MS : RECHECK_MS);
    const jobs = [...lostComments(facts), ...(again.followUps ?? []), ...watch];
    return { ...again, followUps: jobs };
  }
  // An operator's stop of all merging has no known end, so it is a "no" and not an "if".
  const opens = (stop === "wait" || stop === "park") && reason !== KILL_SWITCH_REASON;
  await recordDecision(run, {
    ...reviewsUsed(snapshot),
    ...(opens
      ? onlyIf(predicate, reason)
      : { outcome: "would-not-merge", because: [{ condition: predicate, reason }] }),
    notice: said,
  });
  if (stop === "wait" && retryAt !== undefined) {
    // Say so once and come back then. The job says what it waits for, so that what ends the wait early can find it.
    const wait = Math.max(RECHECK_MS, retryAt.getTime() - run.deps.clock.now().getTime());
    const next = later(run, wait);
    return ended(reason, "waiting for a known time", [
      stopJob(said),
      { ...next, payload: { ...next.payload, waitsFor: reason } },
      ...watch,
    ]);
  }
  return ended(reason, "refused", [stopJob(said), ...watch]);
}

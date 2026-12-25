import { LeaseLostError, RateLimitedError, TransientError } from "../../core/types.js";
import type { Handler } from "../../core/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { planMerge } from "../merge/plan.js";
import { interpretMergeResult, resumeMerge } from "../merge/result.js";
import type { MergeMode, MergePlan, MergeRefusal } from "../merge/types.js";

import { ignore, isOutcome, ownership, scopeOf } from "./common.js";
import { SHADOW_FLAG, liveKeyOf } from "./effect.js";
import { handOver, markFinished } from "./finished.js";
import { readGateFacts } from "./gateFacts.js";
import type { GateDeps, GateFacts } from "./gateFacts.js";
import { finishMerged, finishShadowed, trackQueue } from "./mergeAfter.js";
import { MERGE_EFFECT, MERGE_READ_EFFECT, countIn } from "./mergeIo.js";
import { readAfter, readMergeFacts, sendMerge } from "./mergeIo.js";
import type { Sent } from "./mergeIo.js";
import { QUEUE_POLL_MS, RECHECK_MS, ended, later, replan } from "./mergeRun.js";
import { storeMergeState, tell, tellNotice } from "./mergeRun.js";
import type { MergeRun } from "./mergeRun.js";
import { stepJob } from "./stages.js";
import { consentStop, gateMissing, writesOff } from "./stageKit.js";
import type { StageOutcome } from "./stageKit.js";

const EVENT = "merge.skipped";
/** Confirmation reads allowed before an unconfirmed merge is handed to a person. */
const MAX_READS = 3;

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
 *   attempted under the job's lease, and an attempt whose outcome is unknown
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
 *   repository is live the merge is made for real under a key of its own. `dry-run`
 *   logs the plan and sends nothing.
 * - Every ending leaves one state: a queued job, one notice job, the merged
 *   pull request, or the record that this head is finished (`finished.ts`).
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
    if (writes === "off") return writesOff(ctx, EVENT, threadKey, head);
    // Every fact is read in this job, and the gate (its rule predicates included) is rebuilt from them.
    const fresh = await readGateFacts(deps, scope, threadKey);
    const setup = deps.gateFor(scope.repo, fresh.rules);
    if (setup === null) return gateMissing(ctx, EVENT, threadKey, head);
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
        if (row?.detail?.[SHADOW_FLAG] === true) return finishShadowed(run, "merge-already-done");
        if (state === "merged") return finishMerged(run, "merge-already-done");
        if (state === "requested" && row?.detail?.["mode"] === "queue") {
          return trackQueue(run, () => settle(run, "queue", { kind: "unknown" }));
        }
        return ended("merge-already-done", "this head was already handled");
      }
      case "confirm-by-read":
        // An earlier job sent the call and never learned the answer: read, do not call again.
        return settle(run, mode, { kind: "unknown" });
      case "plan":
        break;
    }

    const plan = await decide(run, fresh);
    if (plan.kind !== "plan") return plan;
    if (plan.mode === "dry-run") {
      ctx.log.event("effect.would", { effect: MERGE_EFFECT, head, strategy: plan.strategy });
      await markFinished(deps, scope, { threadKey, head }, "dry-run");
      return ended("merge-dry-run", "dry run: the merge was planned and not sent");
    }
    if (plan.mode === "manual") {
      const last = await lastLook(run, fresh);
      return last.kind === "plan" ? markReady(run) : last;
    }

    // In shadow mode too: until the answer is in, nobody knows that the call was not a real one.
    // A row found `reserved` is taken over. This relies on the order below: `markAttempted` always
    // comes before the call, so `reserved` means that nothing was sent. Two jobs may both get past
    // this point, but only the one whose lease holds can mark the attempt.
    const held = await deps.effects.reserve(threadKey, MERGE_EFFECT, rowKey, head);
    if (!held.reserved && held.existing.state !== "reserved") {
      throw new TransientError("the merge of this head is being settled by another job");
    }
    const last = await lastLook(run, fresh);
    if (last.kind !== "plan") {
      await deps.effects.release(threadKey, MERGE_EFFECT, rowKey);
      return last;
    }
    // Fenced by the lease. A row left `reserved` was never sent, so the next holder plans again.
    if (!(await deps.effects.markAttempted(threadKey, MERGE_EFFECT, rowKey, ctx.lease))) {
      throw new LeaseLostError();
    }
    const sent = await sendMerge(scope, last, writes);
    return sent.kind === "held-back" ? shadowMerged(run, last) : settle(run, last.mode, sent);
  };
}

/** Plans the merge on `gateFacts`, or returns the outcome that ends the job because it may not be made. */
async function decide(run: MergeRun, gateFacts: GateFacts): Promise<MergePlan | StageOutcome> {
  const { deps, scope, setup, threadKey, head } = run;
  const facts = await readMergeFacts(deps, scope, setup, threadKey, head, gateFacts);
  if (facts.pr.ok && facts.pr.value.state === "open" && facts.pr.value.headSha !== head) {
    return replan(run, facts.pr.value.headSha, "head-moved");
  }
  const plan = planMerge(facts, setup.merge, setup.capabilities, deps.clock.now());
  if (plan.kind === "plan") return plan;
  return refused(run, plan, facts.eligibility.result.kind === "blocked");
}

/**
 * The last reads before the write. The pull request's facts are read again
 * and judged by the gate's own predicate list; then that this installation
 * still owns the repository under the epoch the job started with; then, last
 * of all, consent and the holds in force.
 *
 * Invariant: fails closed. What cannot be read is refused or waited for as
 * the gate would, or throws and the job is retried; nothing is sent. The
 * write may go out only for a returned plan.
 */
async function lastLook(run: MergeRun, earlier: GateFacts): Promise<MergePlan | StageOutcome> {
  const { deps, ctx, scope, threadKey, head } = run;
  const plan = await decide(run, await readGateFacts(deps, scope, threadKey, earlier));
  if (plan.kind !== "plan") return plan;
  const grant = await ownership(deps, scope.repo);
  if (!grant.allowed || grant.epoch !== scope.epoch) {
    return ignore(ctx, EVENT, "not-owned", "the repository changed owner");
  }
  const withheld = await consentStop(deps, ctx, EVENT, scope.pr);
  if (withheld !== null) return withheld;
  // The gate owns the notice of a hold, so the head goes back to it.
  if ((await deps.holds.active(threadKey)).length > 0) return replan(run, head, "hold");
  return plan;
}

/**
 * Shadow mode held the call back: the state moves as if it had been sent.
 *
 * Invariant: the attempt becomes a flagged row in one write, whatever the
 * mode is by now, because what the plan held back was not a merge. When the
 * mode has changed, the job plans again and merges for real.
 */
async function shadowMerged(run: MergeRun, plan: MergePlan): Promise<StageOutcome> {
  // No queue entry exists to follow, so a shadow enqueue ends where the queue would have: merged.
  const detail = { mode: plan.mode, state: "merged", [SHADOW_FLAG]: true };
  await run.deps.effects.confirm(run.threadKey, MERGE_EFFECT, run.rowKey, detail);
  return finishShadowed(run, "merge-shadowed");
}

/** `manual` mode: one comment says the pull request is ready; a person merges. */
async function markReady(run: MergeRun): Promise<StageOutcome> {
  const { deps, ctx, scope, threadKey, head } = run;
  const result = await handOver(deps, ctx, scope, { threadKey, head });
  if (result === "not-owned" || result === "no-consent") {
    return ignore(ctx, EVENT, result, "the pull request was not marked ready");
  }
  if (result === "posted") {
    deps.metrics.inc("hail_merges_total", { mode: "manual", result: "requested" });
  }
  return ended("merge-marked-ready", "a person merges this pull request");
}

/** What there is to settle: every answer but the held-back call of shadow mode. */
type Answer = Exclude<Sent, { kind: "held-back" }>;

/** Works out what the call did from a fresh read, and moves the effect record accordingly. */
async function settle(run: MergeRun, planned: MergeMode, call: Answer): Promise<StageOutcome> {
  const { deps, ctx, threadKey, head, rowKey } = run;
  const mode = planned === "dry-run" || planned === "manual" ? "direct" : planned;
  const release = async (): Promise<void> => {
    await deps.effects.release(threadKey, MERGE_EFFECT, rowKey, true);
    await deps.effects.clearHead(threadKey, MERGE_READ_EFFECT, head);
  };
  if (call.kind === "mode-changed") {
    // Nothing was sent: plan again in the mode that holds now.
    await release();
    throw new TransientError("the write mode changed before the merge was sent");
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
      });
      // A queue entry is followed by a job; an armed auto-merge is the code host's from here on.
      if (outcome.what !== "enqueued") await markFinished(deps, run.scope, run, "requested");
      return ended(
        `merge-${outcome.what}`,
        `the merge was requested (${outcome.what})`,
        outcome.what === "enqueued" ? [later(run, QUEUE_POLL_MS)] : [],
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
  if (call.kind === "rate-limited" && call.retryAt !== undefined) {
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
      `Check the merge requirements on the code host, then comment \`${run.scope.settings.tags.retry}\` or merge by hand.`,
    ]),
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
): Promise<StageOutcome> {
  const { reason, stop, notice, retryAt } = refusal;
  run.ctx.log.event("gate.blocked", { head: run.head, reason, stop, at: "merge" });
  if (stop === "skip") {
    // Somebody else queued it. Hail has no entry of its own to follow, so it looks again: the queue
    // may drop the pull request without telling anybody.
    if (reason === "already-queued") {
      return ended(reason, "somebody else queued it", [later(run, QUEUE_POLL_MS)]);
    }
    // Somebody armed it, so the code host carries this head.
    if (refusal.predicate === "already-requested") {
      await markFinished(run.deps, run.scope, run, "requested");
    }
    return { kind: "ignored", reason, summary: "nothing to merge" };
  }
  if (stop === "retry") throw new TransientError(`merge: ${reason}`);
  if (byGate) return replan(run, run.head, reason, RECHECK_MS);
  const said =
    notice === null
      ? tell(run, reason, "A merge condition does not hold.", [
          `Resolve the condition, then comment \`${run.scope.settings.tags.retry}\`.`,
        ])
      : tellNotice(run, notice);
  if (stop === "wait" && retryAt !== undefined) {
    // Merging opens again at a known time: say so once and come back then.
    const wait = Math.max(RECHECK_MS, retryAt.getTime() - run.deps.clock.now().getTime());
    return ended(reason, "waiting for a known time", [said, later(run, wait)]);
  }
  return ended(reason, "refused", [said]);
}

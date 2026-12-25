import { LeaseLostError, SupersededError, TransientError } from "../../core/types.js";
import type { Handler, HandlerContext, NewJob } from "../../core/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { decideBranchDeletion, planMerge } from "../merge/plan.js";
import { nextQueueStep } from "../merge/queue.js";
import { interpretMergeResult, resumeMerge } from "../merge/result.js";
import type { MergeCallOutcome } from "../merge/result.js";
import type { MergeMode, MergeRefusal } from "../merge/types.js";
import { buildNotice } from "../notices.js";
import type { Notice } from "../types.js";

import { ignore, isOutcome, ownership, scopeOf } from "./common.js";
import type { Scope } from "./common.js";
import { effect } from "./effect.js";
import { executeJob } from "./gate.js";
import { attempt, readGateFacts } from "./gateFacts.js";
import type { GateDeps, GateSetup } from "./gateFacts.js";
import {
  MERGE_EFFECT,
  MERGE_READ_EFFECT,
  QUEUE_FAILURE_EFFECT,
  countIn,
  prFacts,
  readAfter,
  readMergeFacts,
  sendMerge,
} from "./mergeIo.js";
import { stepJob } from "./stages.js";
import { consentStop, stopJob } from "./stageKit.js";
import type { StageOutcome } from "./stageKit.js";

const EVENT = "merge.skipped";
/** Confirmation reads allowed before an unconfirmed merge is handed to a person. */
const MAX_READS = 3;
/** How soon an unconfirmed merge, a quiet wait or a queue entry is looked at again. */
const RECHECK_MS = 60_000;
const QUEUE_POLL_MS = 5 * 60_000;

interface Run {
  readonly deps: GateDeps;
  readonly ctx: HandlerContext;
  readonly scope: Scope;
  readonly setup: GateSetup;
  readonly threadKey: string;
  readonly head: string;
}

const later = (run: Run, ms: number): NewJob => ({
  ...executeJob(run.threadKey, run.head),
  availableAt: new Date(run.deps.clock.now().getTime() + ms),
});
const done = (
  reason: string,
  summary: string,
  followUps: readonly NewJob[] = [],
): StageOutcome => ({
  kind: "done",
  reason,
  summary,
  followUps,
});
const say = (run: Run, reason: string, why: string, actions: readonly string[]): Notice =>
  buildNotice({
    kind: "gate-blocked",
    threadKey: run.threadKey,
    head: run.head,
    reason,
    what: "The pull request was not merged by Hail.",
    why,
    actions: [...actions],
  });
/** The gate decides again, for whatever the head now is: a moved head is planned afresh, never announced. */
const replan = (run: Run, head: string, reason: string): StageOutcome =>
  done(reason, "the gate decides again", [stepJob("run.merge", run.threadKey, head)]);

/**
 * The merge executor: the handler of a `run.merge` job that carries the
 * gate's pass (`executeJob`). Thin IO shell over `planMerge`,
 * `interpretMergeResult`, `resumeMerge` and `nextQueueStep`.
 *
 * Invariants:
 * - The merge is planned on facts read in this job, and the SAME predicate
 *   list the gate evaluated is asked again immediately before the write;
 *   consent is the last thing read before it.
 * - One merge call per (thread, head): the effect is reserved, marked
 *   attempted under the job's lease, and an attempt whose outcome is unknown
 *   is settled by reading the pull request, never by calling again.
 * - The call carries the expected head. A head that moved is planned again
 *   by the gate and is never a notice.
 * - Shadow mode and `dry-run` end normally with `effect.would` and record
 *   nothing as merged.
 * - A branch another open pull request targets is never deleted.
 * - Every ending leaves one state: a queued job, a wait with an expiry, one
 *   notice job, or the merged pull request.
 */
export function mergeHandler(deps: GateDeps): Handler {
  return async (ctx): Promise<StageOutcome> => {
    const threadKey = ctx.job.threadKey;
    const scope = await scopeOf(deps, ctx, EVENT);
    if (isOutcome(scope)) return scope;
    if (writeModeOf(scope.host, scope.repo) === "off") {
      return ignore(ctx, EVENT, "writes-off", "writes are off for this repository");
    }
    const head = ctx.job.payload["headSha"];
    if (typeof head !== "string" || head === "") {
      return ignore(ctx, EVENT, "head-unknown", "the job names no commit");
    }
    // Every fact is read in this job, and the gate (its rule predicates included) is rebuilt from them.
    const fresh = await readGateFacts(deps, scope, threadKey);
    const setup = deps.gateFor(scope.repo, fresh.rules);
    if (setup === null) return ignore(ctx, EVENT, "gate-not-configured", "no gate is configured");
    const run: Run = { deps, ctx, scope, setup, threadKey, head };

    const row = await deps.effects.get(threadKey, MERGE_EFFECT, head);
    const step = resumeMerge(row?.state ?? "absent");
    const mode = setup.merge.mode;
    if (step === "done") {
      if (row?.detail?.["mode"] === "queue" && row.detail["merged"] !== true)
        return trackQueue(run);
      return done("merge-already-done", "this head was already handled");
    }
    if (step === "confirm-by-read") {
      // An earlier job sent the call and never learned the answer: read, do not call again.
      return mode === "dry-run"
        ? done("merge-dry-run", "nothing to confirm")
        : settle(run, mode, { kind: "unknown" });
    }

    const facts = await readMergeFacts(deps, scope, setup, threadKey, head, fresh);
    if (facts.pr.ok && facts.pr.value.state === "open" && facts.pr.value.headSha !== head) {
      return replan(run, facts.pr.value.headSha, "head-moved");
    }
    const plan = planMerge(facts, setup.merge, setup.capabilities, deps.clock.now());
    if (plan.kind === "refusal") {
      return refused(run, plan, facts.eligibility.result.kind === "blocked");
    }
    // Consent is the last thing read before the write.
    const stop = await consentStop(deps, ctx, EVENT, scope.pr);
    if (stop !== null) return stop;

    if (plan.mode === "dry-run") {
      ctx.log.event("effect.would", { effect: MERGE_EFFECT, head, strategy: plan.strategy });
      return done("merge-dry-run", "dry run: the merge was planned and not sent");
    }
    if (writeModeOf(scope.host, scope.repo) !== "live") {
      // The guard logs `effect.would` and sends nothing; nothing is recorded as merged.
      await sendMerge(scope, plan, Object.values(scope.settings.tags));
      return done("merge-shadowed", "shadow mode: the merge was not sent");
    }
    const grant = await ownership(deps, scope.repo);
    if (!grant.allowed || grant.epoch !== scope.epoch) {
      throw new SupersededError("the repository changed owner");
    }
    const held = await deps.effects.reserve(threadKey, MERGE_EFFECT, head, head);
    if (!held.reserved && held.existing.state !== "reserved") {
      throw new TransientError("the merge of this head is being settled by another job");
    }
    if (!(await deps.effects.markAttempted(threadKey, MERGE_EFFECT, head, ctx.lease))) {
      await deps.effects.release(threadKey, MERGE_EFFECT, head);
      throw new LeaseLostError();
    }
    const sent = await sendMerge(scope, plan, Object.values(scope.settings.tags));
    return settle(run, plan.mode, sent.kind === "shadowed" ? { kind: "unknown" } : sent);
  };
}

/** Works out what the call did from a fresh read, and moves the effect record accordingly. */
async function settle(
  run: Run,
  mode: Exclude<MergeMode, "dry-run">,
  call: MergeCallOutcome,
): Promise<StageOutcome> {
  const { deps, ctx, threadKey, head } = run;
  const reads = countIn(await deps.effects.get(threadKey, MERGE_READ_EFFECT, head), "reads");
  const after = await readAfter(run.scope);
  const outcome = interpretMergeResult(
    { expectedHead: head, mode, readsDone: reads, maxReads: MAX_READS },
    call,
    after,
  );
  ctx.log.event("merge.result", { head, mode, result: outcome.kind });
  deps.metrics.inc("hail_merges_total", { result: outcome.kind });
  switch (outcome.kind) {
    case "merged":
      await deps.effects.confirm(threadKey, MERGE_EFFECT, head, { mode, merged: true });
      return merged(run);
    case "requested": {
      const at = deps.clock.now().toISOString();
      await deps.effects.confirm(threadKey, MERGE_EFFECT, head, {
        mode,
        enqueuedAt: at,
        absent: 0,
      });
      const track = outcome.what === "enqueued" ? [later(run, QUEUE_POLL_MS)] : [];
      return done(`merge-${outcome.what}`, `the merge was requested (${outcome.what})`, track);
    }
    case "unconfirmed":
      await deps.effects.confirm(threadKey, MERGE_READ_EFFECT, head, { reads: reads + 1 });
      return done("merge-unconfirmed", `not confirmed yet (${outcome.reason})`, [
        later(run, RECHECK_MS),
      ]);
    case "merged-other-head":
      return done("merged-other-head", "merged at another commit", [
        stopJob(
          say(
            run,
            "merged-other-head",
            "The pull request was merged at a commit Hail did not review.",
            ["Review the merged commit."],
          ),
        ),
      ]);
    case "not-merged": {
      // A definite answer or a read proved that nothing was written: the head may be tried again.
      await deps.effects.release(threadKey, MERGE_EFFECT, head, true);
      if (outcome.stop === "retry") throw new TransientError(`merge: ${outcome.reason}`);
      if (outcome.reason === "head-moved") {
        return replan(run, after.ok ? after.value.headSha : head, "head-moved");
      }
      if (outcome.stop === "route" && outcome.routeTo !== undefined) {
        return done(outcome.reason, `routed to ${outcome.routeTo}`, [
          stepJob(outcome.routeTo, threadKey, head),
        ]);
      }
      if (!outcome.notify)
        return { kind: "ignored", reason: outcome.reason, summary: "nothing to merge" };
      return done(outcome.reason, "the forge did not merge", [
        stopJob(
          say(
            run,
            outcome.reason,
            `The code host did not merge the pull request (${outcome.reason}).`,
            ["Check the pull request on the code host, then ask Hail to retry."],
          ),
        ),
      ]);
    }
  }
}

/** After a confirmed merge: drop the thread's waits and delete the head branch where that is safe. */
async function merged(run: Run): Promise<StageOutcome> {
  const { deps, ctx, scope, setup, threadKey, head } = run;
  await deps.waits.clear(threadKey);
  const pr = await attempt(() => scope.host.prs.get(scope.pr));
  if (pr.ok && setup.merge.mode !== "manual") {
    const pull = pr.value;
    const dependents = await attempt(async () => {
      const open = await scope.host.prs.list(scope.repo, {
        state: "open",
        baseBranch: pull.headBranch,
      });
      return open.filter((other) => other.ref.number !== pull.ref.number).length;
    });
    const deletion = decideBranchDeletion(prFacts(pull), dependents, setup.merge);
    ctx.log.event("merge.branch", { head, delete: deletion.delete, reason: deletion.reason });
    if (deletion.delete) {
      await effect(
        deps,
        ctx,
        scope,
        { threadKey, kind: "merge-branch-delete", key: head, head },
        () => scope.host.repo.deleteBranch(scope.repo, pull.headBranch),
        // A branch that is gone was deleted; one that is still there is deleted now.
        async () => ({
          happened: (await scope.host.repo.branchHead(scope.repo, pull.headBranch)) === null,
        }),
      );
    }
  }
  ctx.log.event("merge.done", { head });
  return done("merged", "merged at the expected head");
}

/** Carries out a refusal of the plan. Exhaustive over the stop taxonomy. */
async function refused(run: Run, refusal: MergeRefusal, byGate: boolean): Promise<StageOutcome> {
  const { deps, ctx, threadKey, head } = run;
  ctx.log.event("gate.blocked", { head, reason: refusal.reason, stop: refusal.stop, at: "merge" });
  const fallback = (): Notice =>
    say(run, refusal.reason, `A merge condition does not hold (${refusal.reason}).`, [
      "Resolve the condition, then ask Hail to retry.",
    ]);
  const tell = (notice: Notice): Notice => run.setup.notice?.(notice) ?? notice;
  switch (refusal.stop) {
    case "skip":
      return { kind: "ignored", reason: refusal.reason, summary: "nothing to merge" };
    case "retry":
      throw new TransientError(`merge: ${refusal.reason}`);
    case "wait": {
      const at = refusal.retryAt?.getTime() ?? 0;
      const wait = Math.max(RECHECK_MS, at - deps.clock.now().getTime());
      return done(refusal.reason, "waiting", [later(run, wait)]);
    }
    case "route":
      // What the gate itself blocks, the gate routes (it asks the loop governor first).
      if (byGate || refusal.routeTo === undefined) return replan(run, head, refusal.reason);
      return done(refusal.reason, `routed to ${refusal.routeTo}`, [
        stepJob(refusal.routeTo, threadKey, head),
      ]);
    case "park": {
      const jobs = refusal.notice === null ? [] : [stopJob(tell(refusal.notice))];
      if (refusal.expiresAt === undefined) {
        return done(refusal.reason, "parked", jobs.length > 0 ? jobs : [stopJob(fallback())]);
      }
      const gate = stepJob("run.merge", threadKey, head);
      await deps.waits.wait(
        threadKey,
        head,
        refusal.reason,
        ["command", "push", "checks", "review", "base-moved", "timer"],
        refusal.expiresAt,
        { onExpiry: "resume", followUp: { kind: gate.kind, payload: gate.payload } },
      );
      return done(refusal.reason, "parked with an expiry", jobs);
    }
    case "refuse":
      return done(refusal.reason, "refused", [stopJob(tell(refusal.notice ?? fallback()))]);
  }
}

/** Looks at a merge-queue entry Hail enqueued and acts on what became of it. */
async function trackQueue(run: Run): Promise<StageOutcome> {
  const { deps, ctx, scope, setup, threadKey, head } = run;
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, head);
  const detail = row?.detail ?? {};
  const since =
    typeof detail["enqueuedAt"] === "string" ? Date.parse(detail["enqueuedAt"]) : Number.NaN;
  const tracked = {
    head,
    enqueuedAt: new Date(since),
    absentObservations: countIn(row, "absent"),
  };
  const look = async (): Promise<
    ReturnType<typeof attempt<{ state: "open" | "closed" | "merged"; headSha: string }>>
  > =>
    attempt(async () => {
      const pr = await scope.host.prs.get(scope.pr);
      return { state: pr.state, headSha: pr.headSha };
    });
  const pr = await look();
  const entry = await attempt(async () => {
    const found = (await scope.host.mergeQueue?.entry(scope.pr)) ?? null;
    return found === null ? null : { state: found.state, headSha: found.headSha };
  });
  const prAfter = entry.ok && entry.value === null ? await look() : undefined;
  const seen = { pr, entry, ...(prAfter === undefined ? {} : { prAfter }) };
  const step = nextQueueStep(tracked, seen, deps.clock.now(), setup.merge);
  ctx.log.event("merge.queue", { head, step: step.kind });
  const remember = (absent: number, extra: Record<string, boolean> = {}): Promise<void> =>
    deps.effects.confirm(threadKey, MERGE_EFFECT, head, { ...detail, absent, ...extra });
  const dequeue = async (): Promise<void> => {
    const queue = scope.host.mergeQueue;
    if (queue === undefined) return;
    await effect(deps, ctx, scope, { threadKey, kind: "merge-dequeue", key: head, head }, () =>
      queue.dequeue(scope.pr),
    );
  };
  switch (step.kind) {
    case "waiting":
      if (tracked.absentObservations > 0) await remember(0);
      return done("merge-queued", "still in the merge queue", [later(run, QUEUE_POLL_MS)]);
    case "unknown":
      if (step.absentObservations !== undefined) await remember(step.absentObservations);
      return done("merge-queue-unknown", "the queue entry could not be established", [
        later(run, QUEUE_POLL_MS),
      ]);
    case "merged":
      await remember(0, { merged: true });
      if (step.atTrackedHead) return merged(run);
      return settle(run, "queue", { kind: "unknown" });
    case "closed":
      return { kind: "ignored", reason: "closed", summary: "closed without merging" };
    case "superseded": {
      if (step.dequeue) await dequeue();
      return replan(run, pr.ok ? pr.value.headSha : head, "head-moved");
    }
    case "stuck":
      return done("queue-stuck", "queued for too long", [
        stopJob(
          say(
            run,
            "queue-stuck",
            "The pull request has been in the merge queue longer than the configured limit.",
            ["Check the merge queue on the code host."],
          ),
        ),
        later(run, QUEUE_POLL_MS),
      ]);
    case "evicted": {
      const { reason } = step.failure;
      await deps.effects.reserve(threadKey, QUEUE_FAILURE_EFFECT, head, head);
      await deps.effects.confirm(threadKey, QUEUE_FAILURE_EFFECT, head, { reason });
      if (step.dequeue) await dequeue();
      return done(reason, "the merge queue rejected the pull request", [
        stopJob(
          say(run, reason, `The merge queue removed the pull request (${reason}).`, [
            "Fix what the queue rejected and push, or ask Hail to retry.",
          ]),
        ),
      ]);
    }
  }
}

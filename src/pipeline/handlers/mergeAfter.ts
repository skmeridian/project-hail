import type { JsonObject } from "../../core/types.js";
import { decideBranchDeletion } from "../merge/plan.js";
import { nextQueueStep } from "../merge/queue.js";

import { effect } from "./effect.js";
import { attempt } from "./gateFacts.js";
import { MERGE_EFFECT, QUEUE_FAILURE_EFFECT, countIn, prFacts } from "./mergeIo.js";
import { QUEUE_POLL_MS, ended, later, replan, storeMergeState, tell } from "./mergeRun.js";
import type { MergeRun } from "./mergeRun.js";
import { readConsentOrRetry } from "./post.js";
import type { StageOutcome } from "./stageKit.js";

/** Effect kind of the head branch's deletion after a merge: key = the merged head. */
export const BRANCH_DELETE_EFFECT = "merge-branch-delete";
/** Effect kind of taking a pull request out of the merge queue: key = the enqueued head. */
export const DEQUEUE_EFFECT = "merge-dequeue";

/**
 * Ends the thread of a merged head: drops its waits and deletes the head
 * branch where that is safe. Safe to run again: every step is idempotent.
 *
 * Invariants:
 * - A branch another open pull request targets is never deleted, and "could
 *   not find out" counts as targeted; both are read here, after the merge.
 * - Only a branch that still points at the merged head is deleted, so a
 *   commit pushed after the merge is not lost.
 * - Consent is read again before the deletion.
 */
export async function finishMerged(run: MergeRun, reason = "merged"): Promise<StageOutcome> {
  const { deps, ctx, scope, setup, threadKey, head } = run;
  const { host, repo } = scope;
  await deps.waits.clear(threadKey);
  const pull = await attempt(() => host.prs.get(scope.pr));
  if (pull.ok && setup.merge.deleteBranch) {
    const { headBranch, ref } = pull.value;
    const dependents = await attempt(async () => {
      const open = await host.prs.list(repo, { state: "open", baseBranch: headBranch });
      return open.filter((other) => other.ref.number !== ref.number).length;
    });
    const deletion = decideBranchDeletion(prFacts(pull.value), dependents, setup.merge);
    const tip = await attempt(() => host.repo.branchHead(repo, headBranch));
    const unmoved = tip.ok && tip.value === head;
    const remove = deletion.delete && unmoved && (await readConsentOrRetry(deps, scope.pr)).granted;
    const kept = !deletion.delete ? deletion.reason : unmoved ? "no-consent" : "branch-moved";
    ctx.log.event("merge.branch", { head, delete: remove, reason: remove ? "safe" : kept });
    if (remove) {
      await effect(
        deps,
        ctx,
        scope,
        { threadKey, kind: BRANCH_DELETE_EFFECT, key: head, head },
        () => host.repo.deleteBranch(repo, headBranch),
        async () => ({ happened: (await host.repo.branchHead(repo, headBranch)) === null }),
      );
    }
  }
  ctx.log.event("merge.done", { head });
  return ended(reason, "merged at the expected head");
}

/**
 * Looks at a merge-queue entry Hail made and acts on what became of it.
 *
 * Invariants: the decision is `nextQueueStep`; nothing is enqueued from here;
 * an unreadable or missing entry is looked at again, not taken for an
 * eviction; an eviction is recorded for its head, so that head is not fed
 * back to the queue; a dequeue needs consent like any write.
 *
 * @param settle Reads what happened when something else merged the pull request.
 */
export async function trackQueue(
  run: MergeRun,
  settle: () => Promise<StageOutcome>,
): Promise<StageOutcome> {
  const { deps, ctx, scope, setup, threadKey, head } = run;
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, run.rowKey);
  const stored = row?.detail?.["enqueuedAt"];
  const enqueuedAt = typeof stored === "string" ? stored : "";
  const absentBefore = countIn(row, "absent");
  const look = () =>
    attempt(async () => {
      const { state, headSha } = await scope.host.prs.get(scope.pr);
      return { state, headSha };
    });
  const pr = await look();
  const entry = await attempt(async () => {
    const found = (await scope.host.mergeQueue?.entry(scope.pr)) ?? null;
    return found === null ? null : { state: found.state, headSha: found.headSha };
  });
  const prAfter = entry.ok && entry.value === null ? await look() : undefined;
  const step = nextQueueStep(
    { head, enqueuedAt: new Date(enqueuedAt), absentObservations: absentBefore },
    { pr, entry, ...(prAfter === undefined ? {} : { prAfter }) },
    deps.clock.now(),
    setup.merge,
  );
  ctx.log.event("merge.queue", { head, step: step.kind });
  const seen = (absent: number): JsonObject => ({ enqueuedAt, absent });
  const dequeue = async (): Promise<void> => {
    const queue = scope.host.mergeQueue;
    if (queue === undefined || !(await readConsentOrRetry(deps, scope.pr)).granted) return;
    await effect(
      deps,
      ctx,
      scope,
      { threadKey, kind: DEQUEUE_EFFECT, key: head, head },
      () => queue.dequeue(scope.pr),
      async () => ({ happened: (await queue.entry(scope.pr)) === null }),
    );
  };
  switch (step.kind) {
    case "waiting":
      if (absentBefore > 0) await storeMergeState(run, "queue", "requested", seen(0));
      return ended("merge-queued", "still in the merge queue", [later(run, QUEUE_POLL_MS)]);
    case "unknown":
      if (step.absentObservations !== undefined) {
        await storeMergeState(run, "queue", "requested", seen(step.absentObservations));
      }
      return ended("merge-queue-unknown", "the queue entry could not be established", [
        later(run, QUEUE_POLL_MS),
      ]);
    case "merged":
      if (!step.atTrackedHead) return settle();
      await storeMergeState(run, "queue", "merged");
      deps.metrics.inc("hail_merges_total", { mode: "queue", result: "merged" });
      return finishMerged(run);
    case "closed":
      return { kind: "ignored", reason: "closed", summary: "closed without merging" };
    case "superseded": {
      if (step.dequeue) await dequeue();
      const now = prAfter?.ok === true ? prAfter : pr;
      return replan(run, now.ok ? now.value.headSha : head, "head-moved");
    }
    case "stuck":
      return ended("queue-stuck", "queued for too long", [
        tell(
          run,
          "queue-stuck",
          "The pull request has been in the merge queue longer than the configured limit.",
          ["Check the merge queue on the code host. Hail keeps watching the entry."],
        ),
        later(run, QUEUE_POLL_MS),
      ]);
    case "evicted": {
      const { reason } = step.failure;
      await deps.effects.reserve(threadKey, QUEUE_FAILURE_EFFECT, head, head);
      await deps.effects.confirm(threadKey, QUEUE_FAILURE_EFFECT, head, { reason });
      if (step.dequeue) await dequeue();
      await storeMergeState(run, "queue", "evicted");
      return ended(reason, "the merge queue rejected the pull request", [
        tell(run, reason, "The merge queue removed or rejected the pull request.", [
          "Fix what the queue rejected and push a new commit, or merge by hand.",
          `Comment \`${scope.settings.tags.retry}\` to queue this commit once more.`,
        ]),
      ]);
    }
  }
}

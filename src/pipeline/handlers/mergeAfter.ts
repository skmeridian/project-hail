import { EffectNotSentError, TransientError } from "../../core/types.js";
import type { EffectRecord, JsonObject } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { writeModeOf } from "../../forge/writeGuard.js";
import { decideBranchDeletion, forecastBranchDeletion } from "../merge/plan.js";
import { nextQueueStep } from "../merge/queue.js";
import { buildNotice } from "../notices.js";
import { readable, unreadable } from "../types.js";
import type { Readable } from "../types.js";

import { stopJob } from "./common.js";
import { effect, recordShadow } from "./effect.js";
import type { EffectKey } from "./effect.js";
import { attempt } from "./gateFacts.js";
import { MERGE_EFFECT, QUEUE_FAILURE_EFFECT, countIn, prFacts } from "./mergeIo.js";
import { QUEUE_POLL_MS, ended, followQueue, replan, storeMergeState, tell } from "./mergeRun.js";
import type { MergeJob, MergeRun } from "./mergeRun.js";
import { readConsentOrRetry } from "./post.js";
import { UNREADABLE_CLOCK, clockOf, isGone, readOwner, stopClock } from "./queueEntry.js";
import { evictionText, readEviction } from "./queueEviction.js";
import type { StageOutcome } from "./stageKit.js";

/** Effect kind of the head branch's deletion after a merge: key = the merged head. */
export const BRANCH_DELETE_EFFECT = "merge-branch-delete";
/** Effect kind of taking a pull request out of the merge queue: key = the head and when it was enqueued. */
export const DEQUEUE_EFFECT = "merge-dequeue";

/** How many other open pull requests target the head branch of `pull`. */
function dependentsOf(run: MergeRun, pull: PullRequest): Promise<Readable<number>> {
  const { host, repo } = run.scope;
  return attempt(async () => {
    const open = await host.prs.list(repo, { state: "open", baseBranch: pull.headBranch });
    return open.filter((other) => other.ref.number !== pull.ref.number).length;
  });
}

/** Whether the branch still points at the merged head. Unreadable counts as moved. */
async function unmoved(run: MergeRun, branch: string): Promise<boolean> {
  const tip = await attempt(() => run.scope.host.repo.branchHead(run.scope.repo, branch));
  return tip.ok && tip.value === run.head;
}

/** Deletes the head branch when the last reads before the call say that it is safe. */
async function deleteHeadBranch(run: MergeRun): Promise<void> {
  const { deps, ctx, scope, setup, threadKey, head } = run;
  const { host, repo } = scope;
  const read = () => attempt(() => host.prs.get(scope.pr));
  const first = await read();
  const branch = first.ok ? first.value.headBranch : null;
  const still = branch !== null && (await unmoved(run, branch));
  const { granted } = await readConsentOrRetry(deps, scope.pr);
  // The last reads: that the pull request IS merged, of which a record of a merge is no proof, and
  // that no other one targets the branch.
  const [now, dependents] = await Promise.all([
    read(),
    first.ok ? dependentsOf(run, first.value) : Promise.resolve(first),
  ]);
  const facts = now.ok ? readable(prFacts(now.value)) : now;
  const decided = decideBranchDeletion(facts, head, dependents, setup.merge);
  const same = still && now.ok && now.value.headBranch === branch;
  const remove = decided.delete && same && granted;
  const kept = !decided.delete ? decided.reason : same ? "no-consent" : "branch-moved";
  ctx.log.event("merge.branch", { head, delete: remove, reason: remove ? "safe" : kept });
  if (!remove) return;
  await effect(
    deps,
    ctx,
    scope,
    { threadKey, kind: BRANCH_DELETE_EFFECT, key: head, head },
    () => host.repo.deleteBranch(repo, branch),
    async () => ({ happened: (await host.repo.branchHead(repo, branch)) === null }),
  );
}

/**
 * Ends the thread of a merged head: drops its waits and deletes the head
 * branch where that is safe. Safe to run again: every step is idempotent.
 *
 * Invariants:
 * - The branch is deleted only when the pull request, read directly before
 *   the deletion, is merged at this head (`decideBranchDeletion`). The
 *   ledger's word for it is not enough.
 * - A branch another open pull request targets is never deleted, and "could
 *   not find out" counts as targeted; both are read after the merge, right
 *   before the deletion.
 * - Only a branch that still points at the merged head is deleted, so a
 *   commit pushed after the merge is not lost.
 * - Consent is read again before the deletion.
 */
export async function finishMerged(run: MergeRun, reason = "merged"): Promise<StageOutcome> {
  const { deps, ctx, setup, threadKey, head } = run;
  await deps.waits.clear(threadKey);
  if (setup.merge.deleteBranch) await deleteHeadBranch(run);
  ctx.log.event("merge.done", { head });
  return ended(reason, "merged at the expected head");
}

/** @throws {TransientError} when the repository left shadow mode, so the job plans again in the mode that holds now. */
function assertStillShadow(run: MergeRun): void {
  if (writeModeOf(run.scope.host, run.scope.repo) === "shadow") return;
  throw new TransientError("the write mode changed after the merge was held back");
}

/**
 * Ends the thread of a head whose merge was held back in shadow mode, with
 * the transitions {@link finishMerged} makes for a real one.
 *
 * Invariants: the pull request is still open, so nothing here can send: the
 * branch's deletion is logged and recorded as held back, never attempted.
 * When shadow mode ended in the meantime the job is retried, and the retry
 * merges for real under the live key.
 *
 * @throws {TransientError} when the repository left shadow mode.
 */
export async function finishShadowed(run: MergeRun, reason: string): Promise<StageOutcome> {
  const { deps, ctx, scope, setup, threadKey, head } = run;
  assertStillShadow(run);
  await deps.waits.clear(threadKey);
  const pull = setup.merge.deleteBranch
    ? await attempt(() => scope.host.prs.get(scope.pr))
    : undefined;
  if (pull?.ok === true) {
    const { headBranch } = pull.value;
    const dependents = await dependentsOf(run, pull.value);
    const { wouldDelete } = forecastBranchDeletion(prFacts(pull.value), dependents, setup.merge);
    const safe = wouldDelete && (await unmoved(run, headBranch));
    if (safe && (await readConsentOrRetry(deps, scope.pr)).granted) {
      ctx.log.event("effect.would", { effect: BRANCH_DELETE_EFFECT, head });
      await recordShadow(deps, { threadKey, kind: BRANCH_DELETE_EFFECT, key: head, head });
    }
  }
  assertStillShadow(run);
  ctx.log.event("merge.done", { head, shadow: true, mode: setup.merge.mode });
  return ended(reason, "shadow mode: the merge was planned and held back");
}

/** The ledger key of taking the entry of `head` made at `enqueuedAt` out of the queue. */
export function dequeueKey(threadKey: string, head: string, enqueuedAt: string): EffectKey {
  // The same head may be queued again after a hold, so the entry is part of the key.
  return { threadKey, kind: DEQUEUE_EFFECT, key: `${head}:${enqueuedAt}`, head };
}

/**
 * Asks the code host to take Hail's entry out of the merge queue, once, with
 * consent. `row` is the merge record that says which entry Hail made.
 *
 * Invariant: the entry is read immediately before the request, and one that
 * is not certainly Hail's is left alone. The request itself names only the
 * pull request, so a person who queues it between the two still loses.
 */
export async function leaveQueue(run: MergeJob, row: EffectRecord | null): Promise<void> {
  const { deps, ctx, scope, threadKey, head } = run;
  const queue = scope.host.mergeQueue;
  if (queue === undefined || !(await readConsentOrRetry(deps, scope.pr)).granted) return;
  const at = row?.detail?.["enqueuedAt"];
  try {
    await effect(
      deps,
      ctx,
      scope,
      dequeueKey(threadKey, head, typeof at === "string" ? at : ""),
      async () => {
        if ((await readOwner(deps, scope, row)) !== "hail") {
          throw new EffectNotSentError("the merge queue holds no entry of Hail's");
        }
        await queue.dequeue(scope.pr);
      },
      async () => ({ happened: isGone(await readOwner(deps, scope, row)) }),
    );
  } catch (error) {
    if (!(error instanceof EffectNotSentError)) throw error;
    ctx.log.event("merge.queue_foreign", { head });
  }
}

/**
 * How long a followed entry may stay unreadable before people are told, once. Half an hour is six
 * looks: longer than most faults of a code host, and nothing merges against anybody's will.
 */
const UNREADABLE_LIMIT_MS = 30 * 60_000;

/** Goes on following an entry (`row`: null for one somebody else made) whose state is not known now, and says so once when that lasts. */
export async function entryUnknown(run: MergeJob, row: EffectRecord | null): Promise<StageOutcome> {
  const at = row?.detail?.["enqueuedAt"];
  const lasted = await clockOf(run, UNREADABLE_CLOCK, typeof at === "string" ? at : "");
  const next = followQueue(run.deps, run.threadKey, run.head, QUEUE_POLL_MS);
  const summary = "the queue entry could not be established";
  if (lasted < UNREADABLE_LIMIT_MS) return ended("merge-queue-unknown", summary, [next]);
  const notice = buildNotice({
    kind: "gate-blocked",
    threadKey: run.threadKey,
    head: run.head,
    reason: "queue-entry-unreadable",
    what: "The pull request may still be in the merge queue.",
    why: `The pull request was in the merge queue${row === null ? ", not by a request on Hail's record" : " because Hail put it there"}, and Hail has not been able to read what became of it for half an hour.`,
    actions: ["Look at the merge queue on the code host. Hail keeps looking too."],
  });
  return ended("merge-queue-unknown", summary, [stopJob(notice), next]);
}

/** Reads one fact of an entry. A failure of any kind is "not known": the entry is looked at again. */
async function tryLook<T>(read: () => Promise<T>): Promise<Readable<T>> {
  return attempt(read).catch(() => unreadable("unreadable", "transient"));
}

/**
 * Looks at a merge-queue entry Hail made and acts on what became of it.
 *
 * Invariants: the decision is `nextQueueStep`; nothing is enqueued from here;
 * an unreadable or missing entry is looked at again, not taken for an
 * eviction; an eviction is recorded for its head, so that head is not fed
 * back to the queue; its one notice says what failed there, or that this could
 * not be read; a dequeue needs consent like any write; holds were looked at
 * before (`leaveQueueWhenHeld`).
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
  const dequeue = (): Promise<void> => leaveQueue(run, row);
  const look = () =>
    tryLook(async () => {
      const { state, headSha } = await scope.host.prs.get(scope.pr);
      return { state, headSha };
    });
  const pr = await look();
  const entry = await tryLook(async () => {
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
  const seen = (absent: number): JsonObject => ({
    ...(typeof row?.detail?.["entryId"] === "string" ? { entryId: row.detail["entryId"] } : {}),
    enqueuedAt,
    absent,
  });
  if (step.kind !== "unknown") await stopClock(run, UNREADABLE_CLOCK);
  switch (step.kind) {
    case "waiting":
      if (absentBefore > 0) await storeMergeState(run, "queue", "requested", seen(0));
      return ended("merge-queued", "still in the merge queue", [
        followQueue(deps, threadKey, head, QUEUE_POLL_MS),
      ]);
    case "unknown":
      if (step.absentObservations !== undefined) {
        await storeMergeState(run, "queue", "requested", seen(step.absentObservations));
      }
      return entryUnknown(run, row);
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
        followQueue(deps, threadKey, head, QUEUE_POLL_MS),
      ]);
    case "evicted": {
      const { reason } = step.failure;
      // Read before anything is recorded: a job that ends here is run again and still tells it.
      const why =
        reason === "queue-evicted"
          ? evictionText(await readEviction(run, enqueuedAt))
          : "The merge queue rejected the pull request.";
      await deps.effects.reserve(threadKey, QUEUE_FAILURE_EFFECT, head, head);
      await deps.effects.confirm(threadKey, QUEUE_FAILURE_EFFECT, head, { reason });
      if (step.dequeue) await dequeue();
      await storeMergeState(run, "queue", "evicted");
      return ended(reason, "the merge queue rejected the pull request", [
        tell(run, reason, why, [
          "Fix what the queue rejected and push a new commit, or merge by hand.",
          `Comment \`${scope.settings.tags.retry}\` to queue this commit once more.`,
        ]),
      ]);
    }
  }
}

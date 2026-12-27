import { errorText } from "../../core/retry.js";
import { EffectNotSentError, TransientError, classifyError } from "../../core/types.js";
import type { EffectRecord, JsonObject } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import type { HostErrorKind } from "../../forge/types.js";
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
import { MERGE_EFFECT, QUEUE_FAILURE_EFFECT, countIn, prFacts, readBranchUse } from "./mergeIo.js";
import { QUEUE_POLL_MS, ended, followQueue, replan, storeMergeState, tell } from "./mergeRun.js";
import type { MergeJob, MergeRun } from "./mergeRun.js";
import { leaveLine } from "./mergeTurn.js";
import { readConsentOrRetry } from "./post.js";
import { UNREADABLE_CLOCK, clockOf, isGone, readOwner, stopClock } from "./queueEntry.js";
import { followEviction } from "./queueRerun.js";
import type { StageOutcome } from "./stageKit.js";
import { unansweredOffs } from "./stops.js";

/** Effect kind of the head branch's deletion after a merge: key = the merged head. */
export const BRANCH_DELETE_EFFECT = "merge-branch-delete";
/** Effect kind of taking a pull request out of the merge queue: key = the head and when it was enqueued. */
export const DEQUEUE_EFFECT = "merge-dequeue";

/** Whether the branch still points at the merged head. Unreadable counts as moved. */
async function unmoved(run: MergeRun, branch: string): Promise<boolean> {
  const tip = await attempt(() => run.scope.host.repo.branchHead(run.scope.repo, branch));
  return tip.ok && tip.value === run.head;
}

/** The answers with which a code host definitely did not delete a branch, and will not next time. */
const REFUSED: ReadonlySet<HostErrorKind> = new Set<HostErrorKind>([
  ...(["forbidden", "protected_branch", "validation", "conflict", "not_mergeable"] as const),
  ...(["not_found", "unsupported"] as const),
]);

/** Whether consent stands and no comment says `off`, also one that nobody acted on or cannot be judged. */
async function stillConsents({ deps, scope, threadKey }: MergeRun): Promise<boolean> {
  const comments = await scope.host.comments.list({ kind: "pr", ...scope.pr });
  const offs = await unansweredOffs(deps, scope, threadKey, comments);
  return offs.length === 0 && (await readConsentOrRetry(deps, scope.pr)).granted;
}

/** Why the head branch may not be deleted, read now, or null when it may. */
async function keptBecause(run: MergeRun): Promise<{ branch: string; kept: string | null }> {
  const { scope, setup, head } = run;
  const { host } = scope;
  // That the pull request IS merged. A record of a merge is no proof of one.
  const now = await attempt(() => host.prs.get(scope.pr));
  if (!now.ok) return { branch: "", kept: "pull-request-unreadable" };
  const branch = now.value.headBranch;
  // Last, because all of it can change at any time: that nobody pushed to the branch, that nothing
  // else uses it, and that nobody withdrew consent.
  const [still, use, granted] = await Promise.all([
    unmoved(run, branch),
    attempt(() => readBranchUse(host, now.value)),
    stillConsents(run),
  ]);
  const decided = decideBranchDeletion(readable(prFacts(now.value)), head, use, setup.merge);
  if (!decided.delete) return { branch, kept: decided.reason };
  return { branch, kept: !still ? "branch-moved" : granted ? null : "no-consent" };
}

/**
 * Deletes the head branch when the last reads say that it is safe. They are
 * made once before the deletion is recorded and again when its turn comes.
 */
async function deleteHeadBranch(run: MergeRun): Promise<void> {
  const { deps, ctx, scope, threadKey, head } = run;
  const { host, repo } = scope;
  const { branch, kept } = await keptBecause(run);
  ctx.log.event("merge.branch", { head, delete: kept === null, reason: kept ?? "safe" });
  if (kept !== null) return;
  let reason = "branch-moved";
  try {
    await effect(
      deps,
      ctx,
      scope,
      { threadKey, kind: BRANCH_DELETE_EFFECT, key: head, head },
      // The commit goes with the request: somebody may push until it arrives.
      () =>
        host.repo.deleteBranch(repo, branch, head).catch((error: unknown) => {
          if (isHostError(error, "head_moved")) {
            throw new EffectNotSentError("the branch moved before its deletion");
          }
          if (!isHostError(error) || !REFUSED.has(error.kind)) throw error;
          reason = `refused-${error.kind.replaceAll("_", "-")}`;
          throw new EffectNotSentError("the code host refused the deletion");
        }),
      async () => ({ happened: (await host.repo.branchHead(repo, branch)) === null }),
      async () => {
        const now = await keptBecause(run);
        if (now.kept === null && now.branch === branch) return;
        reason = now.kept ?? "branch-moved";
        throw new EffectNotSentError("the branch may not be deleted any more");
      },
    );
  } catch (error) {
    if (!(error instanceof EffectNotSentError)) throw error;
    ctx.log.event("merge.branch", { head, delete: false, reason });
  }
}

/**
 * {@link deleteHeadBranch} for a merge that is done and on record. Best
 * effort: whatever goes wrong is logged and the branch may stay.
 *
 * @throws {LeaseLostError} when the job is somebody else's now.
 */
async function tidyBranch(run: MergeRun): Promise<void> {
  const { ctx, head } = run;
  try {
    await deleteHeadBranch(run);
  } catch (error) {
    if (classifyError(error).retryClass === "lease-lost") throw error;
    const fields = { head, delete: false, reason: "outcome-unknown", error: errorText(error) };
    ctx.log.event("merge.branch", fields);
  }
}

/**
 * Ends the thread of a merged head: drops its waits and deletes the head
 * branch where that is safe. Safe to run again: every step is idempotent.
 *
 * Invariants:
 * - The branch is deleted only when the pull request, read directly before
 *   the deletion, is merged at this head (`decideBranchDeletion`). The
 *   ledger's word for it is not enough.
 * - A branch that another open pull request merges into or comes from is
 *   never deleted, nor the default branch, and "could not find out" counts
 *   as used; all of it is read after the merge, right before the deletion.
 * - Only a branch that still points at the merged head is deleted, so a
 *   commit pushed after the merge is not lost.
 * - Consent is read again before the deletion, and a comment that says `off`
 *   keeps the branch, also one that no job handled yet. All of these reads are
 *   made again when the request's turn comes.
 * - The merge is told as done before the branch is touched, and a deletion
 *   that goes wrong is not tried again: it never makes a finished merge a
 *   failed job, however many attempts earlier jobs spent at this head.
 */
export async function finishMerged(run: MergeRun, reason = "merged"): Promise<StageOutcome> {
  const { deps, ctx, setup, threadKey, head } = run;
  await deps.waits.clear(threadKey);
  ctx.log.event("merge.done", { head });
  if (setup.merge.deleteBranch) await tidyBranch(run);
  return ended(reason, "merged at the expected head", await leaveLine(deps, threadKey));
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
    const use = await attempt(() => readBranchUse(scope.host, pull.value));
    const { wouldDelete } = forecastBranchDeletion(prFacts(pull.value), use, setup.merge);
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
  lookMs: number,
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
        followQueue(deps, threadKey, head, lookMs),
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
      if (reason === "queue-evicted") return followEviction(run, enqueuedAt, null);
      await deps.effects.reserve(threadKey, QUEUE_FAILURE_EFFECT, head, head);
      await deps.effects.confirm(threadKey, QUEUE_FAILURE_EFFECT, head, { reason });
      if (step.dequeue) await dequeue();
      await storeMergeState(run, "queue", "evicted");
      return ended(reason, "the merge queue rejected the pull request", [
        tell(run, reason, "The merge queue rejected the pull request.", [
          "Fix what the queue rejected and push a new commit, or merge by hand.",
          `Comment \`${scope.settings.tags.retry}\` to queue this commit once more.`,
        ]),
      ]);
    }
  }
}

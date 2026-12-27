import { queuedNow } from "./common.js";
import { standingRow } from "./effect.js";
import type { GateFacts } from "./gateFacts.js";
import { finishMerged } from "./mergeAfter.js";
import { QUEUE_FAILURE_EFFECT } from "./mergeIo.js";
import { RECHECK_MS, ended, followQueue, later, storeMergeState, tell } from "./mergeRun.js";
import type { MergeJob, MergeRun } from "./mergeRun.js";
import { UNREADABLE_CLOCK, clockOf, stopClock } from "./queueEntry.js";
import { evictionText, readEviction } from "./queueEviction.js";
import type { StageOutcome } from "./stageKit.js";

/** Effect kind of the record that a head is in the merge queue by somebody else's hand. */
export const FOREIGN_ENTRY = "merge-queue-foreign";
/** Effect kind of the clock since when such an entry is missing. */
export const FOREIGN_GONE_CLOCK = "merge-queue-foreign-gone";

const recordKey = ({ threadKey, head }: Pick<MergeJob, "threadKey" | "head">) => ({
  threadKey,
  kind: FOREIGN_ENTRY,
  // As `clockOf` builds it. Hail does not know when somebody else queued the head.
  key: `${head}:`,
});

/** Whether Hail follows an entry of this head that somebody else made. */
export async function followsForeign(run: MergeJob): Promise<boolean> {
  return (await standingRow(run.deps, run.scope, recordKey(run))) !== null;
}

/**
 * The head is in the queue and Hail has no record that it put it there: a
 * request of its own that was never answered is settled before the merge is
 * planned (`claimUnanswered`). Hail remembers the entry and looks again: the
 * queue may drop the pull request without telling anybody. An entry that
 * stays longer than `queueStuckAfterMs` is told of once, like Hail's own.
 */
export async function followForeign(
  run: MergeRun,
  reason: string,
  lookMs: number,
): Promise<StageOutcome> {
  const lasted = await clockOf(run, FOREIGN_ENTRY, "");
  await stopClock(run, FOREIGN_GONE_CLOCK);
  await stopClock(run, UNREADABLE_CLOCK);
  // Named as a look at an entry, so that a hold, a stop or the kill switch wakes it.
  const next = followQueue(run.deps, run.threadKey, run.head, lookMs);
  if (lasted < run.setup.merge.queueStuckAfterMs) {
    return ended(reason, "somebody else queued it; looking again later", [next]);
  }
  return ended("queue-stuck", "queued by somebody else for too long", [
    tell(
      run,
      "queue-stuck",
      "The pull request is in the merge queue, not by a request on Hail's record, and has been there longer than the configured limit.",
      ["Check the merge queue on the code host. Hail keeps watching the entry."],
    ),
    next,
  ]);
}

/**
 * What became of an entry somebody else made, once it left the queue. Null
 * when Hail follows none, or when the usual plan decides: the entry is still
 * there, the head moved, or the pull request was closed.
 *
 * Invariants:
 * - Nothing is sent to the queue from here, and the entry is never removed.
 * - A queue drops an entry at the moment it merges it, so the pull request is
 *   read again, and a missing entry counts only when it is still missing a
 *   minute later.
 * - An entry that is gone without a merge is recorded as a failure of this
 *   head, like an eviction of Hail's own, whatever the reason: only a new
 *   commit or a person queues it again. People are told once, with the reason
 *   where the code host gives one.
 */
export async function foreignEntryLeft(
  run: MergeRun,
  facts: GateFacts,
): Promise<StageOutcome | null> {
  const { deps, ctx, scope, setup, threadKey, head } = run;
  if (setup.merge.mode !== "queue" || !(await followsForeign(run))) return null;
  const { pr } = facts.snapshot;
  if (!pr.ok || pr.value.inMergeQueue !== false) return null;
  const now = await scope.host.prs.get(scope.pr);
  if (now.headSha !== head || now.state === "closed") return null;
  if ((await queuedNow(scope.host, now)) === true) return null;
  if (now.state === "merged") {
    await storeMergeState(run, "queue", "merged");
    return finishMerged(run);
  }
  if ((await clockOf(run, FOREIGN_GONE_CLOCK, "")) < RECHECK_MS) {
    return ended("merge-queue-unknown", "the entry is missing; looking once more", [
      later(run, RECHECK_MS),
    ]);
  }
  const reason = "queue-entry-gone";
  const since = (await standingRow(deps, scope, recordKey(run)))?.detail?.["at"];
  const why = evictionText(await readEviction(run, typeof since === "string" ? since : ""));
  ctx.log.event("merge.queue_foreign_gone", { head });
  await deps.effects.reserve(threadKey, QUEUE_FAILURE_EFFECT, head, head);
  await deps.effects.confirm(threadKey, QUEUE_FAILURE_EFFECT, head, { reason });
  await storeMergeState(run, "queue", "evicted");
  return ended(reason, "left the merge queue without a merge", [
    tell(run, reason, `${why} No request on Hail's record had put it there.`, [
      "If the queue rejected it, push a fix, or merge by hand.",
      `Comment \`${scope.settings.tags.retry}\` to let Hail queue this commit.`,
    ]),
  ]);
}

import type { EffectRecord } from "../../core/types.js";
import type { PullRequest, QueueRemoval } from "../../forge/types.js";

import { SHADOW_FLAG, liveKeyOf } from "./effect.js";
import { DEQUEUE_EFFECT } from "./mergeAfter.js";
import {
  MERGE_EFFECT,
  MERGE_READ_EFFECT,
  QUEUED_BASE_EFFECT,
  QUEUE_FAILURE_EFFECT,
} from "./mergeIo.js";
import type { MergeJob } from "./mergeRun.js";
import { queuedAt } from "./queueEntry.js";

/** Effect kind of the one write allowed after a stop: key = the head and when it was enqueued. */
export const STOP_DEQUEUE_EFFECT = "merge-dequeue-stop";

/**
 * Whether the queue threw out an entry that is gone. Pure.
 *
 * `explained`: something else accounts for it. Hail asked for the removal,
 * directly after it read the entry as its own, or the pull request was closed
 * or got a new commit. Then only the code host's record of a removal later
 * than the entry can still say that it was the queue.
 *
 * Invariant: whatever is not known counts as the queue's decision. `removal`
 * is null when the code host has no record, "unreadable" when the read failed.
 */
export function thrownOutByQueue(
  explained: boolean,
  removal: QueueRemoval | null | "unreadable",
  enqueuedAt: string,
): boolean {
  if (!explained || removal === "unreadable") return true;
  if (removal === null || Date.parse(removal.at) < Date.parse(enqueuedAt)) return false;
  return removal.reason !== "manual";
}

/** Whether Hail sent a request to take this entry out, after a hold or after a stop. */
async function askedFor(
  run: Pick<MergeJob, "deps" | "threadKey">,
  entry: string,
): Promise<boolean> {
  const { deps, threadKey } = run;
  for (const kind of [DEQUEUE_EFFECT, STOP_DEQUEUE_EFFECT]) {
    const key = await liveKeyOf(deps, { threadKey, kind, key: entry });
    const row = await deps.effects.get(threadKey, kind, key);
    if (row !== null && row.state !== "reserved" && row.detail?.[SHADOW_FLAG] !== true) return true;
  }
  return false;
}

/**
 * Drops the merge record of an entry that left the queue without a merge,
 * around a hold or a stop. When the queue threw the head out, that is recorded
 * first (`QUEUE_FAILURE_EFFECT`).
 *
 * Invariant: a head the queue threw out stays recorded as a failure of that
 * head through every kind of stop; only a new commit or a retry by a person
 * queues it again. Nobody is told here, because after some stops Hail may post
 * nothing: the merge plan refuses the head later, with its one notice.
 *
 * Except on another base branch than the head was queued for: what the queue
 * of the old branch decided says nothing about the new one, and the thread
 * starts over there.
 *
 * @param pull The pull request, read after the entry was found gone.
 */
export async function forgetEntry(
  run: Pick<MergeJob, "deps" | "ctx" | "scope" | "threadKey" | "head">,
  row: EffectRecord,
  pull: Pick<PullRequest, "state" | "headSha" | "baseBranch">,
): Promise<void> {
  const { deps, ctx, scope, threadKey, head } = run;
  const at = queuedAt(row);
  // Closing it or pushing to it takes it out as well.
  const changed = pull.state !== "open" || pull.headSha !== head;
  const branch = (await deps.effects.get(threadKey, QUEUED_BASE_EFFECT, head))?.detail?.["branch"];
  const rebased = typeof branch === "string" && branch !== pull.baseBranch;
  const explained = changed || (await askedFor(run, `${row.head ?? row.key}:${at}`));
  const last = async (): Promise<QueueRemoval | null | "unreadable"> => {
    try {
      return (await scope.host.mergeQueue?.lastRemoval?.(scope.pr)) ?? null;
    } catch {
      ctx.signal.throwIfAborted();
      return "unreadable";
    }
  };
  if (!rebased && thrownOutByQueue(explained, explained ? await last() : null, at)) {
    ctx.log.event("merge.queue_evicted", { head });
    await deps.effects.reserve(threadKey, QUEUE_FAILURE_EFFECT, head, head);
    await deps.effects.confirm(threadKey, QUEUE_FAILURE_EFFECT, head, { reason: "queue-evicted" });
  }
  await deps.effects.clearHead(threadKey, MERGE_EFFECT, head);
  await deps.effects.clearHead(threadKey, MERGE_READ_EFFECT, head);
}

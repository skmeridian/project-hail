import { FOLLOWS_QUEUE } from "../../core/killSwitch.js";
import type { EffectRecord, NewJob } from "../../core/types.js";
import type { Readable } from "../types.js";

import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { liveKeyOf } from "./effect.js";
import { executeJob } from "./gate.js";
import { attempt } from "./gateFacts.js";
import { holdsInForce } from "./holds.js";
import { MERGE_EFFECT, MERGE_READ_EFFECT } from "./mergeIo.js";
import { RECHECK_MS, ended, followQueue, replan } from "./mergeRun.js";
import type { MergeRun } from "./mergeRun.js";
import type { StageOutcome } from "./stageKit.js";

/** Whether a merge record says that Hail put the head into the merge queue and still follows it. */
export function isFollowed(row: Pick<EffectRecord, "state" | "detail">): boolean {
  const { state, detail } = row;
  return state === "confirmed" && detail?.["state"] === "requested" && detail["mode"] === "queue";
}

/**
 * The job that looks at Hail's merge-queue entry now, in place of the look
 * planned for later. Empty when Hail follows no entry. For the moment a hold
 * appears or consent ends: the queue may merge at any time. The entry is that
 * of the planned look, whose head may be older than `head`.
 *
 * Invariant: safe to repeat. Only a planned look is replaced, and by the
 * same look, so the entry is always followed by one job.
 */
export async function lookAtQueueNow(
  deps: Pick<HandlerDeps, "effects" | "jobs">,
  threadKey: string,
  head: string,
): Promise<NewJob[]> {
  const planned = (await deps.jobs.list({ threadKey, states: ["queued"] })).find(
    (job) => job.kind === "run.merge" && job.payload["waitsFor"] === FOLLOWS_QUEUE,
  );
  const named = planned?.payload["headSha"];
  const at = typeof named === "string" ? named : head;
  const key = { threadKey, kind: MERGE_EFFECT, key: at };
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, await liveKeyOf(deps, key));
  if (row === null || !isFollowed(row)) return [];
  await deps.jobs.supersedeQueued(threadKey, "queue-look", ["run.merge"]);
  return [executeJob(threadKey, at)];
}

/** What {@link leaveQueueWhenHeld} needs from the code that follows the entry. */
export interface QueueAccess {
  /** The pull request as it was just read; its body is where a hold may stand. */
  readonly pull: { readonly body: string };
  /** Asks the code host to take the entry out, once, with consent and ownership checked. */
  dequeue(): Promise<void>;
  /** True when the entry is gone. Read from the code host. */
  gone(): Promise<boolean>;
  /** True when the pull request is still open at the tracked head. Read from the code host. */
  unmerged(): Promise<boolean>;
}

/**
 * Takes a held pull request out of the merge queue and gives it back to the
 * gate, which posts the one notice of the hold. Null when no hold is in force.
 *
 * Invariants:
 * - Every hold counts, by command or in the description (`holdsInForce`).
 * - The merge record is dropped only after the code host said that the entry
 *   is gone AND, read after that, that the pull request is still open at this
 *   head. So it proves that nothing was merged, and the head may be queued
 *   again once the hold is lifted.
 * - Until then the entry is looked at again soon, and so it is when the holds
 *   cannot be read.
 */
export async function leaveQueueWhenHeld(
  run: MergeRun,
  scope: Scope,
  queue: QueueAccess,
): Promise<StageOutcome | null> {
  const { deps, ctx, threadKey, head } = run;
  const holds = await attempt(() => holdsInForce(deps, scope, threadKey, queue.pull));
  const again = (why: string): StageOutcome =>
    ended("merge-queue-unknown", why, [followQueue(deps, threadKey, head, RECHECK_MS)]);
  if (!holds.ok) return again("the holds could not be read; looking again soon");
  if (holds.value.byCommand.length + holds.value.inBody.length === 0) return null;

  await queue.dequeue();
  const left: Readable<boolean> = await attempt(
    async () => (await queue.gone()) && (await queue.unmerged()),
  );
  ctx.log.event("merge.held", { head, left: left.ok && left.value });
  if (!left.ok || !left.value) return again("on hold; not known to have left the merge queue");
  await deps.effects.clearHead(threadKey, MERGE_EFFECT, head);
  await deps.effects.clearHead(threadKey, MERGE_READ_EFFECT, head);
  return replan(run, head, "hold");
}

import { LeaseLostError } from "../../core/types.js";
import type { JsonObject, NewJob } from "../../core/types.js";

import type { HandlerDeps } from "./deps.js";
import { SHADOW_FLAG, liveKeyOf, standingRow } from "./effect.js";
import { executeJob } from "./gate.js";
import { holdsInForce } from "./holds.js";
import { dequeueKey, leaveQueue } from "./mergeAfter.js";
import { MERGE_EFFECT, MERGE_READ_EFFECT } from "./mergeIo.js";
import { RECHECK_MS, ended, later, replan } from "./mergeRun.js";
import type { MergeJob } from "./mergeRun.js";
import type { StageOutcome } from "./stageKit.js";

/** Whether a merge record says that Hail put the head into the merge queue and still follows it. */
function followsQueue(detail: JsonObject | null | undefined): boolean {
  return detail?.["state"] === "requested" && detail["mode"] === "queue";
}

/**
 * The job that looks at Hail's merge-queue entry of `head` now, in place of
 * the look planned for later. Empty when Hail has no entry there. For the
 * moment a hold appears: the queue may merge at any time.
 *
 * Invariant: safe to repeat. Only a planned look is replaced, and by the
 * same look, so the entry is always followed by one job.
 */
export async function lookAtQueueNow(
  deps: Pick<HandlerDeps, "effects" | "jobs">,
  threadKey: string,
  head: string,
): Promise<NewJob[]> {
  const key = { threadKey, kind: MERGE_EFFECT, key: head, head };
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, await liveKeyOf(deps, key));
  if (row?.state !== "confirmed" || !followsQueue(row.detail)) return [];
  await deps.jobs.supersedeQueued(threadKey, "hold", ["run.merge"]);
  return [executeJob(threadKey, head)];
}

/** How often the holds are read before "cannot be read" counts as a hold, and how far apart. */
const HOLD_READS = 3;
const REREAD_MS = 2_000;

/**
 * Whether anything holds the pull request, read now: a hold by command or in
 * the description. `unknown` when that cannot be read, for whatever reason,
 * and `over` when the pull request is no longer open at the tracked head.
 */
async function holdNow(run: MergeJob): Promise<"held" | "free" | "over" | "unknown"> {
  const { deps, scope, threadKey, head } = run;
  try {
    const pull = await scope.host.prs.get(scope.pr);
    if (pull.state !== "open" || pull.headSha !== head) return "over";
    const { byCommand, inBody } = await holdsInForce(deps, scope, threadKey, pull);
    return byCommand.length + inBody.length > 0 ? "held" : "free";
  } catch {
    return "unknown";
  }
}

/**
 * Takes a held pull request out of the merge queue and gives it back to the
 * gate, which posts the one notice of a hold, or waits while the holds cannot
 * be read. Null when Hail follows no entry of this head or it may stay. Asked
 * before any other fact, so a fact that cannot be read does not keep a held
 * pull request in the queue.
 *
 * Invariants:
 * - Every hold counts, by command or in the description (`holdsInForce`).
 * - Holds that cannot be read count as a hold: they are read again within
 *   seconds, and then the entry comes out. Nobody is told that the pull
 *   request is on hold then, because nobody placed one.
 * - The merge record is dropped only after the code host said that the entry
 *   is gone AND, read after that, that the pull request is still open at this
 *   head. So it proves that nothing was merged, and the head may be queued
 *   again once nothing holds it. Until then the entry is looked at again
 *   soon, and a removal that was asked for is carried through.
 */
export async function leaveQueueWhenHeld(run: MergeJob): Promise<StageOutcome | null> {
  const { deps, ctx, scope, threadKey, head } = run;
  const { mergeQueue } = scope.host;
  const merge = { threadKey, kind: MERGE_EFFECT, key: head, head };
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, await liveKeyOf(deps, merge));
  if (mergeQueue === undefined || row?.state !== "confirmed" || !followsQueue(row.detail)) {
    return null;
  }
  const at = row.detail?.["enqueuedAt"];
  const enqueuedAt = typeof at === "string" ? at : "";
  const asked = await standingRow(deps, scope, dequeueKey(threadKey, head, enqueuedAt));
  // Hail asked for the removal already, and what became of it was not established.
  const leaving = asked !== null && asked.detail?.[SHADOW_FLAG] !== true;
  const hold = await holdNow(run);
  if (hold === "over" || (hold === "free" && !leaving)) return null;
  const before = ctx.job.payload["unreadHolds"];
  const reads = typeof before === "number" ? before + 1 : 1;
  if (hold === "unknown" && !leaving && reads < HOLD_READS) {
    const next = later(run, REREAD_MS);
    const job = { ...next, payload: { ...next.payload, unreadHolds: reads } };
    return ended("hold-unreadable", "the holds could not be read; reading them again", [job]);
  }

  const reason = { held: "hold", unknown: "hold-unreadable", free: "hold-lifted" }[hold];
  let left = false;
  try {
    await leaveQueue(run, enqueuedAt);
    if ((await mergeQueue.entry(scope.pr)) === null) {
      const now = await scope.host.prs.get(scope.pr);
      left = now.state === "open" && now.headSha === head;
    }
  } catch (error) {
    // A lost lease ends the job. Anything else leaves the entry where it was, or unknown.
    if (error instanceof LeaseLostError) throw error;
  }
  ctx.log.event("merge.held", { head, reason, left });
  if (!left) {
    const why = "not known to have left the merge queue; looking again soon";
    return ended("merge-queue-unknown", why, [later(run, RECHECK_MS)]);
  }
  await deps.effects.clearHead(threadKey, MERGE_EFFECT, head);
  await deps.effects.clearHead(threadKey, MERGE_READ_EFFECT, head);
  return replan(run, head, reason);
}

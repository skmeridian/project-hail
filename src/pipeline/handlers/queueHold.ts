import { FOLLOWS_QUEUE } from "../../core/killSwitch.js";
import { isLeaseNotHeld } from "../../core/types.js";
import type { NewJob } from "../../core/types.js";
import { buildNotice } from "../notices.js";
import type { Notice } from "../types.js";

import { readChangeRequests } from "./changeRequests.js";
import { stopJob } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { SHADOW_FLAG, liveKeyOf, standingRow } from "./effect.js";
import { executeJob } from "./gate.js";
import { holdsInForce } from "./holds.js";
import { readNewComments } from "./newComments.js";
import { dequeueKey, leaveQueue } from "./mergeAfter.js";
import { MERGE_EFFECT, MERGE_READ_EFFECT } from "./mergeIo.js";
import { QUEUE_POLL_MS, RECHECK_MS, ended, followQueue, replan } from "./mergeRun.js";
import type { MergeJob } from "./mergeRun.js";
import { HOLD_UNREAD_CLOCK, NOT_LEFT_CLOCK, TELL_AFTER_MS, clockOf } from "./queueEntry.js";
import { isFollowed, queuedAt, readAgain, readOwner, stopClock } from "./queueEntry.js";
import type { StageOutcome } from "./stageKit.js";
import { sortThreads } from "./threadAccess.js";
import { tryTellUncounted } from "./uncounted.js";
import type { PassedOver } from "./uncounted.js";

/** Reason of the notice that a held pull request is in the merge queue by somebody else's hand. */
export const HELD_BY_OTHER = "held-in-queue";

/**
 * The job that looks at Hail's merge-queue entry now, in place of the look
 * planned for later. Empty when Hail follows no entry and waits for no answer. For the moment a hold
 * appears or consent ends: the queue may merge at any time. The entry is that
 * of the planned look, whose head may be older than `head`.
 *
 * Invariant: safe to repeat. Only a planned look is replaced, and by the
 * same look, so the entry is always followed by one job.
 */
export async function lookAtQueueNow(
  deps: Pick<HandlerDeps, "effects" | "jobs">,
  threadKey: string,
  head: string | null,
): Promise<NewJob[]> {
  const planned = (await deps.jobs.list({ threadKey, states: ["queued"] })).find(
    (job) => job.kind === "run.merge" && job.payload["waitsFor"] === FOLLOWS_QUEUE,
  );
  const named = planned?.payload["headSha"];
  const at = typeof named === "string" ? named : head;
  if (at === null) return [];
  const key = { threadKey, kind: MERGE_EFFECT, key: at };
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, await liveKeyOf(deps, key));
  // An unanswered request may have made an entry too; the look settles it.
  if (row === null || (row.state !== "attempted" && !isFollowed(row))) return [];
  await deps.jobs.supersedeQueued(threadKey, "queue-look", ["run.merge"]);
  return [executeJob(threadKey, at)];
}

/**
 * What keeps a queued pull request from merging: a hold, a person's standing
 * request for changes, or a stranger's open thread in which somebody replied
 * whose word counts.
 */
type Held = "held" | "requested" | "raised";

/**
 * Whether anything holds the pull request, read now: a hold by command or in
 * the description, an `off` that nobody handled yet, a review by a person
 * that requests changes and still stands, or a raised thread. `over` when the
 * pull request is no longer open at the tracked head, and the error when any
 * of it cannot be read. {@link PassedOver}: nothing holds it, but there are
 * reviews that do not block it.
 */
async function holdNow(
  run: MergeJob,
  enqueuedAt: string,
): Promise<Held | "over" | PassedOver | { error: unknown }> {
  const { deps, scope, threadKey, head } = run;
  try {
    const pull = await scope.host.prs.get(scope.pr);
    if (pull.state !== "open" || pull.headSha !== head) return "over";
    const comments = await scope.host.comments.list({ kind: "pr", ...scope.pr });
    const read = Promise.resolve(comments);
    const { byCommand, inBody } = await holdsInForce(deps, scope, threadKey, pull, read);
    if (byCommand.length + inBody.length > 0) return "held";
    // The queue can merge before the job of an `off` ran. The gate queues that job.
    if ((await readNewComments(deps, scope, threadKey, head, comments)).off) return "held";
    const kept = { threadKey, head, enqueuedAt };
    const { standing, uncounted } = await readChangeRequests(deps, scope, threadKey, kept);
    if (standing.length > 0) return "requested";
    if (scope.settings.requestsFrom === "everyone") return { requests: uncounted, threads: [] };
    const open = (await scope.host.threads.list(scope.pr)).filter(({ resolved }) => !resolved);
    const { passed, raised } = await sortThreads(deps, scope, open, kept);
    return raised.length > 0 ? "raised" : { requests: uncounted, threads: passed };
  } catch (error) {
    return { error };
  }
}

/** Reason of the notice that a held pull request could not be taken out of the merge queue. */
export const HELD_NOT_LEFT = "held-not-left";

/** The notice that a pull request that must not merge is still in the queue. Posted once per head. */
function stillQueued({ threadKey, head }: MergeJob, reason: string): Notice {
  const why =
    reason === "hold"
      ? "The pull request is on hold"
      : reason === "changes-requested"
        ? "A person requested changes"
        : reason === "threads-unresolved"
          ? "A review thread is open"
          : "Hail could not read whether anything holds the pull request";
  return buildNotice({
    kind: "gate-blocked",
    threadKey,
    head,
    reason: HELD_NOT_LEFT,
    what: "The pull request may still be in the merge queue.",
    why: `${why}, and Hail could not take it out of the merge queue. The queue can still merge it. Hail keeps trying.`,
    actions: ["Take the pull request out of the merge queue on the code host."],
  });
}

/** Tells people, once per head, that a pull request that must not merge is in the queue by somebody else's hand. */
function heldByOther(run: MergeJob, hold: Held): StageOutcome {
  const { deps, ctx, threadKey, head } = run;
  const next = followQueue(deps, threadKey, head, QUEUE_POLL_MS);
  const follow = { ...next, payload: { ...next.payload, toldForeign: true } };
  ctx.log.event("merge.held", { head, reason: HELD_BY_OTHER, left: false });
  const summary = "on hold, and in the merge queue by somebody else's hand";
  if (ctx.job.payload["toldForeign"] === true) return ended(HELD_BY_OTHER, summary, [follow]);
  const [why, settle] = {
    held: ["The pull request is on hold", "lift the hold"],
    requested: ["A person requested changes", "settle the request for changes"],
    raised: ["A review thread is open", "resolve the thread"],
  }[hold];
  const notice = buildNotice({
    kind: "gate-blocked",
    threadKey,
    head,
    reason: HELD_BY_OTHER,
    what: "The pull request must not merge now and is in the merge queue.",
    why: `${why}, but it is in the merge queue, and Hail is not certain that it put it there itself. Hail leaves such an entry alone, so the queue can still merge it.`,
    actions: [`Take the pull request out of the merge queue on the code host, or ${settle}.`],
  });
  return ended(HELD_BY_OTHER, summary, [stopJob(notice), follow]);
}

/**
 * Takes a held pull request out of the merge queue and gives it back to the
 * gate, which posts the one notice of a hold, or waits while the holds cannot
 * be read. Null when Hail follows no entry of this head or it may stay. Asked
 * before any other fact, so a fact that cannot be read does not keep a held
 * pull request in the queue.
 *
 * Invariants:
 * - Every hold counts, by command or in the description (`holdsInForce`), and
 *   so does a standing request for changes that blocks (`readChangeRequests`).
 *   About one that does not block, people are told, and the entry stays.
 * - A stranger's thread that the merge passes over holds it as well once
 *   somebody replied whose word counts (`sortThreads`). No other thread is
 *   looked at here: the gate looked at them all before the entry was made.
 * - Holds that cannot be read count as a hold: they are read again within
 *   seconds or minutes, by the kind of failure (`readAgain`), and then the
 *   entry comes out. Nobody is told that the pull request is on hold then,
 *   because nobody placed one.
 * - Only the entry Hail made is taken out (`ownerOfEntry`). When a held pull
 *   request is in the queue by another hand, or that is not certain, people
 *   are told once and the entry stays.
 * - The merge record is dropped only after the code host said that the queue
 *   holds no entry AND, read after that, that the pull request is still open
 *   at this head. So it proves that nothing was merged, and the head may be
 *   queued again once nothing holds it. Until then the entry is looked at
 *   again soon, and a removal that was asked for is carried through.
 * - When that lasts longer than two minutes, people are told once how to take
 *   it out, and Hail keeps trying.
 */
export async function leaveQueueWhenHeld(run: MergeJob): Promise<StageOutcome | null> {
  const { deps, ctx, scope, threadKey, head } = run;
  const merge = { threadKey, kind: MERGE_EFFECT, key: head, head };
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, await liveKeyOf(deps, merge));
  if (scope.host.mergeQueue === undefined || row === null || !isFollowed(row)) return null;
  const enqueuedAt = queuedAt(row);
  const asked = await standingRow(deps, scope, dequeueKey(threadKey, head, enqueuedAt));
  // Hail asked for the removal already, and what became of it was not established.
  const leaving = asked !== null && asked.detail?.[SHADOW_FLAG] !== true;
  const found = await holdNow(run, enqueuedAt);
  let hold: Exclude<typeof found, PassedOver> | "free";
  if (typeof found === "object" && "requests" in found) {
    await tryTellUncounted(deps, ctx, scope, threadKey, found);
    hold = "free";
  } else hold = found;
  if (typeof hold === "string") await stopClock(run, HOLD_UNREAD_CLOCK);
  if (hold === "over" || (hold === "free" && !leaving)) return null;
  if (typeof hold === "object" && !leaving) {
    const reason = "hold-unreadable";
    const again = await readAgain(run, hold.error, HOLD_UNREAD_CLOCK, enqueuedAt, reason);
    if (again !== null) return again;
  }

  const reason = {
    held: "hold",
    requested: "changes-requested",
    raised: "threads-unresolved",
    free: "hold-lifted",
    unread: "hold-unreadable",
  }[typeof hold === "object" ? "unread" : hold];
  let left = false;
  try {
    const owner = await readOwner(deps, scope, row);
    if (owner === "other" || owner === "unsure") {
      return hold === "held" || hold === "requested" || hold === "raised"
        ? heldByOther(run, hold)
        : null;
    }
    if (owner === "hail") await leaveQueue(run, row);
    if ((await scope.host.mergeQueue.entry(scope.pr)) === null) {
      const now = await scope.host.prs.get(scope.pr);
      left = now.state === "open" && now.headSha === head;
    }
  } catch (error) {
    // A lease that is lost or cannot be read ends the job. Anything else leaves the entry where it was, or unknown.
    if (isLeaseNotHeld(error)) throw error;
  }
  ctx.log.event("merge.held", { head, reason, left });
  if (!left) {
    deps.metrics.inc("hail_merge_queue_not_left_total", { reason });
    const lasted = await clockOf(run, NOT_LEFT_CLOCK, enqueuedAt);
    const notices = lasted < TELL_AFTER_MS ? [] : [stopJob(stillQueued(run, reason))];
    const next = followQueue(deps, threadKey, head, RECHECK_MS);
    return ended(
      "merge-queue-unknown",
      "not known to have left the merge queue; looking again soon",
      [...notices, next],
    );
  }
  await stopClock(run, NOT_LEFT_CLOCK);
  await deps.effects.clearHead(threadKey, MERGE_EFFECT, head);
  await deps.effects.clearHead(threadKey, MERGE_READ_EFFECT, head);
  return replan(run, head, reason);
}

import { FOLLOWS_QUEUE } from "../../core/killSwitch.js";
import { isLeaseNotHeld } from "../../core/types.js";
import type { Job, NewJob } from "../../core/types.js";
import type { PullRequest } from "../../forge/types.js";
import { buildNotice } from "../notices.js";
import type { Notice } from "../types.js";

import { readBase } from "./baseFacts.js";
import { readChangeRequests } from "./changeRequests.js";
import { stopJob } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { SHADOW_FLAG, liveKeyOf, standingRow } from "./effect.js";
import { executeJob } from "./gate.js";
import { holdsInForce } from "./holds.js";
import { readNewComments } from "./newComments.js";
import { dequeueKey, leaveQueue } from "./mergeAfter.js";
import { MERGE_EFFECT, QUEUED_BASE_EFFECT } from "./mergeIo.js";
import { threadsHoldNow } from "./queueThreads.js";
import { QUEUE_POLL_MS, RECHECK_MS, ended, followQueue, replan } from "./mergeRun.js";
import type { MergeJob } from "./mergeRun.js";
import { HOLD_UNREAD_CLOCK, NOT_LEFT_CLOCK, TELL_AFTER_MS, clockOf } from "./queueEntry.js";
import { forgetEntry } from "./queueGone.js";
import { isFollowed, mayHaveEntry, queuedAt, readAgain, readOwner } from "./queueEntry.js";
import { stopClock } from "./queueEntry.js";
import type { StageOutcome } from "./stageKit.js";
import { tryTellUncounted } from "./uncounted.js";
import type { PassedOver } from "./uncounted.js";

/** Reason of the notice that a held pull request is in the merge queue by somebody else's hand. */
export const HELD_BY_OTHER = "held-in-queue";

/** The queued job that looks at a merge-queue entry later, whoever made the entry. */
export async function plannedLook(
  { jobs }: Pick<HandlerDeps, "jobs">,
  threadKey: string,
): Promise<Job | undefined> {
  return (await jobs.list({ threadKey, states: ["queued"] })).find(
    (job) => job.kind === "run.merge" && job.payload["waitsFor"] === FOLLOWS_QUEUE,
  );
}

/**
 * The job that looks at the merge-queue entry Hail follows now, in place of the look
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
  const planned = await plannedLook(deps, threadKey);
  const named = planned?.payload["headSha"];
  const at = typeof named === "string" ? named : head;
  if (at === null) return [];
  const key = { threadKey, kind: MERGE_EFFECT, key: at };
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, await liveKeyOf(deps, key));
  // An unanswered request may have made an entry too; the look settles it.
  // An entry somebody else made has no such row, only the planned look.
  if (planned === undefined && !mayHaveEntry(row)) return [];
  await deps.jobs.supersedeQueued(threadKey, "queue-look", ["run.merge"]);
  return [executeJob(threadKey, at)];
}

/**
 * The job that looks at a followed entry now, beside the look planned for
 * later. Empty when none is planned: nobody follows it, or it is looked at now.
 *
 * Invariant: the planned look stays, so nothing is lost when the caller ends
 * without storing this job. That is what lets another thread's job ask for it.
 * The woken look plans the next one under the usual key, which joins the two.
 */
export async function wakeLook(
  deps: Pick<HandlerDeps, "jobs">,
  threadKey: string,
): Promise<NewJob[]> {
  const planned = await plannedLook(deps, threadKey);
  if (planned === undefined) return [];
  const { kind, payload } = planned;
  const head = typeof payload["headSha"] === "string" ? payload["headSha"] : "";
  return [{ kind, threadKey, dedupeKey: `${threadKey}:run.merge:look-now:${head}`, payload }];
}

/** What keeps a queued pull request from merging: a hold, a person's standing request for changes, a review thread, or another base branch. */
type Held = "held" | "requested" | "threads" | "rebased";

/** On hold, or an `off` stands. `lost`: the jobs of commands whose event never came. */
interface OnHold {
  readonly lost: readonly NewJob[];
}

/** For people: what holds the pull request, and how that ends. */
const HELD_TEXT: Readonly<Record<Held, { readonly why: string; readonly end: string }>> = {
  held: { why: "The pull request is on hold", end: "lift the hold" },
  requested: { why: "A person requested changes", end: "settle the request for changes" },
  threads: {
    why: "A review thread is open, or somebody commented after its answer",
    end: "settle the thread",
  },
  rebased: {
    why: "The pull request no longer points at the branch it was queued for, or Hail does not merge into that branch",
    end: "point it at that branch again",
  },
};

/**
 * Whether anything holds the pull request, read now: a hold by command or in
 * the description, an `off` that nobody handled yet, or a review by a person
 * that requests changes and still stands, or a review thread that the gate
 * would not pass and in which somebody whose word counts takes part (`threadsHoldNow`). A base branch that is not the one
 * the entry was made for, or that Hail does not merge into, holds it as well:
 * nobody has shown that the code host always drops the entry then. `over` when the pull request is no
 * longer open at the tracked head, and the error when any of it cannot be read.
 * {@link PassedOver}: nothing holds it, and these are the reviews that do not block it.
 */
async function holdNow(
  run: MergeJob,
  enqueuedAt: string,
): Promise<OnHold | Exclude<Held, "held"> | "over" | PassedOver | { error: unknown }> {
  const { deps, scope, threadKey, head } = run;
  try {
    const pull = await scope.host.prs.get(scope.pr);
    if (pull.state !== "open" || pull.headSha !== head) return "over";
    const comments = await scope.host.comments.list({ kind: "pr", ...scope.pr });
    const read = Promise.resolve(comments);
    const { byCommand, inBody } = await holdsInForce(deps, scope, threadKey, pull, read);
    const news = readNewComments(deps, scope, threadKey, head, comments);
    if (byCommand.length + inBody.length > 0) {
      // The hold is certain. Commands that cannot be read now are read at the next look.
      return { lost: await news.then(({ jobs }) => jobs).catch(() => []) };
    }
    // The queue can merge before the job of an `off` ran.
    const { off, jobs } = await news;
    if (off) return { lost: jobs };
    const kept = { threadKey, head, enqueuedAt };
    const { standing, uncounted } = await readChangeRequests(deps, scope, threadKey, kept);
    if (standing.length > 0) return "requested";
    const threads = await threadsHoldNow(run, pull, comments, kept);
    if (threads === "held") return "threads";
    const queued = await deps.effects.get(threadKey, QUEUED_BASE_EFFECT, head);
    const branch = queued?.detail?.["branch"];
    if (typeof branch === "string" && branch !== pull.baseBranch) return "rebased";
    const listed = deps.facts.baseBranches(scope.repo);
    if (!(await readBase(scope.host, pull, listed)).mergesInto) return "rebased";
    return { requests: uncounted, threads };
  } catch (error) {
    return { error };
  }
}

/** What the merge queue is left for, as the reason of the outcome. */
const HELD_REASON: Readonly<Record<Held, string>> = {
  held: "hold",
  requested: "changes-requested",
  threads: "threads-unresolved",
  rebased: "base-changed",
};
const HELD_KINDS = ["held", "requested", "threads", "rebased"] as const;

/** Reason of the notice that a held pull request could not be taken out of the merge queue. */
export const HELD_NOT_LEFT = "held-not-left";

/** The notice that a pull request that must not merge is still in the queue. Posted once per head. */
function stillQueued({ threadKey, head }: MergeJob, reason: string): Notice {
  const held = HELD_KINDS.find((kind) => HELD_REASON[kind] === reason);
  const why =
    held === undefined
      ? "Hail could not read whether anything holds the pull request"
      : HELD_TEXT[held].why;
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
function heldByOther(run: MergeJob, hold: Held, lost: readonly NewJob[]): StageOutcome {
  const { deps, ctx, threadKey, head } = run;
  const next = followQueue(deps, threadKey, head, QUEUE_POLL_MS);
  const follow = { ...next, payload: { ...next.payload, toldForeign: true } };
  ctx.log.event("merge.held", { head, reason: HELD_BY_OTHER, left: false });
  const summary = "on hold, and in the merge queue by somebody else's hand";
  if (ctx.job.payload["toldForeign"] === true)
    return ended(HELD_BY_OTHER, summary, [...lost, follow]);
  const notice = buildNotice({
    kind: "gate-blocked",
    threadKey,
    head,
    reason: HELD_BY_OTHER,
    what: "The pull request must not merge now and is in the merge queue.",
    why: `${HELD_TEXT[hold].why}, but it is in the merge queue, and Hail is not certain that it put it there itself. Hail leaves such an entry alone, so the queue can still merge it.`,
    actions: [
      `Take the pull request out of the merge queue on the code host, or ${HELD_TEXT[hold].end}.`,
    ],
  });
  return ended(HELD_BY_OTHER, summary, [...lost, stopJob(notice), follow]);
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
 * - A review thread the gate would not pass takes the entry out as well, when
 *   somebody whose word counts takes part in it (`threadsHoldNow`). About a
 *   stranger's open thread that does not, people are told, and the entry stays.
 * - An entry whose pull request points at another branch than it was queued
 *   for, or at one Hail does not merge into, comes out in the same way.
 * - Holds that cannot be read count as a hold: they are read again within
 *   seconds or minutes, by the kind of failure (`readAgain`), and then the
 *   entry comes out. Nobody is told that the pull request is on hold then,
 *   because nobody placed one.
 * - Only the entry Hail made is taken out (`ownerOfEntry`). When a held pull
 *   request is in the queue by another hand, or that is not certain, people
 *   are told once and the entry stays.
 * - While an entry stays, the job of a command whose event was lost is queued
 *   here. Once the entry is out, the gate queues it.
 * - The merge record is dropped only after the code host said that the queue
 *   holds no entry AND, read after that, that the pull request is still open
 *   at this head. So it proves that nothing was merged, and the head may be
 *   queued again once nothing holds it, unless the queue had thrown it out
 *   (`forgetEntry`). Until then the entry is looked at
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
  let hold: Held | "free" | "over" | { error: unknown };
  let lost: readonly NewJob[] = [];
  if (typeof found === "object" && "requests" in found) {
    await tryTellUncounted(deps, ctx, scope, threadKey, found);
    hold = "free";
  } else if (typeof found === "object" && "lost" in found) {
    hold = "held";
    ({ lost } = found);
  } else hold = found;
  if (typeof hold === "string") await stopClock(run, HOLD_UNREAD_CLOCK);
  if (hold === "over" || (hold === "free" && !leaving)) return null;
  if (typeof hold === "object" && !leaving) {
    const reason = "hold-unreadable";
    const again = await readAgain(run, hold.error, HOLD_UNREAD_CLOCK, enqueuedAt, reason);
    if (again !== null) return again;
  }

  const reason = {
    ...HELD_REASON,
    free: "hold-lifted",
    unread: "hold-unreadable",
  }[typeof hold === "object" ? "unread" : hold];
  let left: PullRequest | null = null;
  try {
    const owner = await readOwner(deps, scope, row);
    if (owner === "other" || owner === "unsure") {
      return typeof hold === "string" && hold !== "free" ? heldByOther(run, hold, lost) : null;
    }
    if (owner === "hail") await leaveQueue(run, row);
    if ((await scope.host.mergeQueue.entry(scope.pr)) === null) {
      const now = await scope.host.prs.get(scope.pr);
      if (now.state === "open" && now.headSha === head) left = now;
    }
  } catch (error) {
    // A lease that is lost or cannot be read ends the job. Anything else leaves the entry where it was, or unknown.
    if (isLeaseNotHeld(error)) throw error;
  }
  ctx.log.event("merge.held", { head, reason, left: left !== null });
  if (left === null) {
    deps.metrics.inc("hail_merge_queue_not_left_total", { reason });
    const lasted = await clockOf(run, NOT_LEFT_CLOCK, enqueuedAt);
    const notices = lasted < TELL_AFTER_MS ? [] : [stopJob(stillQueued(run, reason))];
    const next = followQueue(deps, threadKey, head, RECHECK_MS);
    return ended(
      "merge-queue-unknown",
      "not known to have left the merge queue; looking again soon",
      [...lost, ...notices, next],
    );
  }
  await stopClock(run, NOT_LEFT_CLOCK);
  await forgetEntry(run, row, left);
  return replan(run, head, reason);
}

import { EffectNotSentError, LeaseLostError } from "../../core/types.js";
import type { EffectRecord, HandlerContext, NewJob } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import type { MergeQueueEntry } from "../../forge/types.js";
import { leaveQueueAfterStop, writeModeOf } from "../../forge/writeGuard.js";
import type { QueueStop } from "../../forge/writeGuard.js";
import { buildNotice } from "../notices.js";

import { ownership } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { liveKeyOf } from "./effect.js";
import type { GateDeps } from "./gateFacts.js";
import { attempt } from "./gateFacts.js";
import { MERGE_EFFECT, MERGE_READ_EFFECT } from "./mergeIo.js";
import { QUEUE_POLL_MS, RECHECK_MS, ended, followQueue } from "./mergeRun.js";
import { readConsentOrRetry } from "./post.js";
import { isFollowed } from "./queueHold.js";
import { stepJob } from "./stages.js";
import { stopJob } from "./stageKit.js";
import type { StageOutcome } from "./stageKit.js";

/** Effect kind of the one write allowed after a stop: key = the head and when it was enqueued. */
export const STOP_DEQUEUE_EFFECT = "merge-dequeue-stop";
/** Reason of the notice that a person must take the pull request out of the merge queue. */
export const QUEUE_NOT_LEFT = "queue-not-left";

const WHY: Readonly<Record<QueueStop, string>> = {
  "no-consent": "The pull request is no longer opted in",
  shadow: "The repository was switched to shadow mode",
  "kill-switch": "An operator stopped all merging",
};

/** True only for an entry that the code host says Hail's own account made. By account id. */
export function madeByHail(
  deps: Pick<HandlerDeps, "self">,
  forgeId: string,
  entry: Pick<MergeQueueEntry, "enqueuedBy">,
): boolean {
  const id = entry.enqueuedBy?.id;
  return id !== undefined && id !== "" && deps.self(forgeId).accountIds.includes(id);
}

/** What ended the permission to merge, read now, or null. `unreadable`: nobody knows. */
async function stopOf(deps: GateDeps, scope: Scope): Promise<QueueStop | "unreadable" | null> {
  if (!(await readConsentOrRetry(deps, scope.pr)).granted) return "no-consent";
  if (writeModeOf(scope.host, scope.repo) === "shadow") return "shadow";
  const killSwitch = await attempt(() => deps.facts.killSwitch());
  if (!killSwitch.ok) return "unreadable";
  return killSwitch.value ? "kill-switch" : null;
}

/**
 * Takes Hail's own entry of `head` out of the merge queue when the permission
 * to merge ended after the head was queued: consent is gone, the repository
 * is in shadow mode, or the kill switch is on. Null when Hail follows no
 * entry of this head or nothing ended.
 *
 * This is the one write Hail makes without consent (ADR 0010): the queue
 * would otherwise merge after a person said stop.
 *
 * Invariants:
 * - Only an entry that Hail's record of this head and the code host's own
 *   answer (who queued it) both call Hail's. Any other is left alone.
 * - The repository's ownership is read immediately before the write, under
 *   the epoch the job started with; an instance that lost it writes nothing.
 * - A repository that is off is refused: this instance gave up its lease.
 * - Nothing else is written to the code host here. A removal that failed or
 *   cannot be confirmed is tried again; the second time a person is told,
 *   once, and Hail keeps trying.
 * - The merge record is dropped only when the entry is gone and, read after
 *   that, the pull request was not merged. A merge that was faster is
 *   recorded as the merge it is.
 */
export async function leaveQueueWhenStopped(
  deps: GateDeps,
  ctx: HandlerContext,
  scope: Scope,
  head: string,
): Promise<StageOutcome | null> {
  const { threadKey } = ctx.job;
  const { host, pr } = scope;
  const queue = host.mergeQueue;
  const rowKey = await liveKeyOf(deps, { threadKey, kind: MERGE_EFFECT, key: head });
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, rowKey);
  if (queue === undefined || row === null || !isFollowed(row)) return null;
  // Off means that this instance gave the repository up, and with it the right to write.
  if (writeModeOf(host, scope.repo) === "off") return null;

  const again = (reason: string, ms: number, tries: number, more: NewJob[] = []): StageOutcome => {
    const next = followQueue(deps, threadKey, head, ms);
    const job = { ...next, payload: { ...next.payload, removals: tries } };
    return ended(reason, "the merge queue is looked at again", [...more, job]);
  };
  const removals = ctx.job.payload["removals"];
  const tries = typeof removals === "number" ? removals : 0;
  const stop = await stopOf(deps, scope);
  if (stop === null) return null;
  if (stop === "unreadable") return again("kill-switch-unreadable", RECHECK_MS, tries);

  const before = await attempt(() => queue.entry(pr));
  if (before.ok && before.value !== null && !madeByHail(deps, pr.repo.forgeId, before.value)) {
    ctx.log.event("merge.queue_foreign", { head, stop });
    // Somebody else's decision. With consent the entry is followed as before; without, Hail is done.
    if (stop === "kill-switch") return null;
    return { kind: "ignored", reason: stop, summary: "the queue entry is not known to be Hail's" };
  }
  if (before.ok && before.value !== null) {
    const sent = await remove(deps, ctx, scope, row, stop);
    if (sent === "not-owned") {
      return { kind: "ignored", reason: sent, summary: "the repository changed owner" };
    }
  }

  const gone = await attempt(async () => (await queue.entry(pr)) === null);
  // Read after the entry: a queue drops an entry at the moment it merges it.
  const pull = await attempt(() => host.prs.get(pr));
  if (!gone.ok || !gone.value || !pull.ok) {
    ctx.log.event("merge.queue_left.warn", { head, stop, tries: tries + 1 });
    if (tries !== 1)
      return again(QUEUE_NOT_LEFT, tries === 0 ? RECHECK_MS : QUEUE_POLL_MS, tries + 1);
    const notice = buildNotice({
      kind: "gate-blocked",
      threadKey,
      head,
      reason: QUEUE_NOT_LEFT,
      what: "The pull request may still be in the merge queue.",
      why: `${WHY[stop]}, and Hail could not confirm that its entry left the merge queue. A person must take the pull request out of the queue, or it can still merge.`,
      actions: ["Take the pull request out of the merge queue on the code host."],
    });
    return again(QUEUE_NOT_LEFT, QUEUE_POLL_MS, tries + 1, [stopJob(notice)]);
  }
  ctx.log.event("merge.queue_left", { head, stop, state: pull.value.state });
  if (pull.value.state === "merged") {
    const state = pull.value.headSha === head ? "merged" : "other-head";
    await deps.effects.confirm(threadKey, MERGE_EFFECT, rowKey, { mode: "queue", state });
    await deps.waits.clear(threadKey);
    deps.metrics.inc("hail_merges_total", { mode: "queue", result: state });
    return ended("merged", "the queue merged the pull request before the stop reached it");
  }
  await deps.effects.clearHead(threadKey, MERGE_EFFECT, head);
  await deps.effects.clearHead(threadKey, MERGE_READ_EFFECT, head);
  // Where Hail still works on the pull request the gate goes on and says what it waits for.
  const goesOn = stop !== "no-consent" && pull.value.state === "open";
  return ended(
    stop,
    "taken out of the merge queue",
    goesOn ? [stepJob("run.merge", threadKey, pull.value.headSha)] : [],
  );
}

/** Asks for the removal, once per entry. A failure is not thrown: the caller reads what became of it. */
async function remove(
  deps: GateDeps,
  ctx: HandlerContext,
  scope: Scope,
  row: EffectRecord,
  stop: QueueStop,
): Promise<"asked" | "not-owned"> {
  const { host, pr, repo, epoch } = scope;
  const head = row.head ?? row.key;
  const key = `${head}:${String(row.detail?.["enqueuedAt"] ?? "")}`;
  let lost = false;
  try {
    const done = await deps.effects.once(
      ctx.job.threadKey,
      STOP_DEQUEUE_EFFECT,
      key,
      async () => {
        const grant = await ownership(deps, repo);
        if (!grant.allowed || grant.epoch !== epoch) {
          lost = true;
          throw new EffectNotSentError("the repository's ownership changed before the write");
        }
        await leaveQueueAfterStop(host, pr, row, stop);
      },
      {
        lease: ctx.lease,
        head,
        probe: async () => ({ happened: (await host.mergeQueue?.entry(pr)) === null }),
      },
    );
    if (!done.ran && done.leaseLost === true) throw new LeaseLostError();
  } catch (error) {
    if (lost) return "not-owned";
    if (error instanceof LeaseLostError || isHostError(error, "rate_limited")) throw error;
    ctx.log.event("merge.queue_leave_failed", { head, stop });
  }
  return "asked";
}

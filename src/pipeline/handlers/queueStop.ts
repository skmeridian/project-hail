import {
  EffectNotSentError,
  LeaseLostError,
  RateLimitedError,
  TransientError,
} from "../../core/types.js";
import type { EffectRecord, HandlerContext, NewJob } from "../../core/types.js";
import { isHostError } from "../../forge/types.js";
import { WriteModeChangedError, leaveQueueAfterStop } from "../../forge/writeGuard.js";
import type { QueueStop } from "../../forge/writeGuard.js";
import { buildNotice } from "../notices.js";

import { ownership } from "./common.js";
import type { Scope } from "./common.js";
import { liveKeyOf } from "./effect.js";
import type { GateDeps } from "./gateFacts.js";
import { MERGE_EFFECT, MERGE_READ_EFFECT } from "./mergeIo.js";
import { QUEUE_POLL_MS, RECHECK_MS, ended, followQueue } from "./mergeRun.js";
import { isFollowed, isGone, readAgain, readOwner, unreadSoFar } from "./queueEntry.js";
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
  unreadable: "Hail could not read whether it may still merge",
  lifted: "Hail had begun to take the pull request out of the merge queue",
};

type Read<T> = { readonly value: T } | { readonly error: unknown };

/** Reads and never throws: here every failure means "not known", and what follows depends on which. */
async function tryRead<T>(read: () => Promise<T>): Promise<Read<T>> {
  try {
    return { value: await read() };
  } catch (error) {
    return { error };
  }
}

/** Consent, read now. A rate limit is thrown as one also when the code host names no reset. */
async function consentGiven(deps: GateDeps, scope: Scope): Promise<boolean> {
  const { granted, reason, retryAt } = await deps.readConsent(scope.pr);
  if (reason === "rate-limited") {
    const soon = new Date(deps.clock.now().getTime() + RECHECK_MS);
    throw new RateLimitedError("consent could not be read: rate limited", retryAt ?? soon);
  }
  if (reason === "unreadable") throw new TransientError("consent could not be read");
  return granted;
}

/** What ended the permission to merge, read now, null when nothing did, or why that is not known. */
async function stopOf(deps: GateDeps, scope: Scope): Promise<Read<QueueStop | null>> {
  const consent = await tryRead(() => consentGiven(deps, scope));
  if ("value" in consent && !consent.value) return { value: "no-consent" };
  if (scope.writes === "shadow") return { value: "shadow" };
  const killSwitch = await tryRead(() => deps.facts.killSwitch());
  if ("value" in killSwitch && killSwitch.value) return { value: "kill-switch" };
  if ("error" in consent) return consent;
  return "error" in killSwitch ? killSwitch : { value: null };
}

/**
 * Takes Hail's own entry of `head` out of the merge queue when the permission
 * to merge ended after the head was queued: consent is gone, the repository
 * is in shadow mode, or the kill switch is on. Consent or a kill switch that
 * cannot be read counts as a stop too, once a few reads within seconds, or
 * a few minutes of rate limit, have failed (`readAgain`). Null when Hail follows no entry of this head or nothing ended.
 *
 * This is the one write Hail makes without consent (ADR 0010): the queue
 * would otherwise merge after a person said stop.
 *
 * Invariants:
 * - Only an entry that Hail's record of this head and the code host's own
 *   answer (who queued it, and which entry it is) both call Hail's
 *   (`ownerOfEntry`). Any other is left alone.
 * - The repository's ownership is read immediately before the write, under
 *   the epoch the job started with; an instance that lost it writes nothing.
 * - A repository that is off is refused: this instance gave up its lease.
 * - A removal that was asked for is carried through, also when the stop was
 *   lifted meanwhile; the gate then decides again.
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
  const run = { deps, ctx, scope, threadKey, head };
  const queue = host.mergeQueue;
  const rowKey = await liveKeyOf(deps, { threadKey, kind: MERGE_EFFECT, key: head });
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, rowKey);
  if (queue === undefined || row === null || !isFollowed(row)) return null;
  // Off means that this instance gave the repository up, and with it the right to write.
  if (scope.writes === "off") return null;

  const again = (reason: string, ms: number, tries: number, more: NewJob[] = []): StageOutcome => {
    const next = followQueue(deps, threadKey, head, ms);
    const payload = { ...next.payload, ...unreadSoFar(run), removals: tries };
    const job = { ...next, payload };
    return ended(reason, "the merge queue is looked at again", [...more, job]);
  };
  const removals = ctx.job.payload["removals"];
  const tries = typeof removals === "number" ? removals : 0;
  const now = await stopOf(deps, scope);
  const asked = await deps.effects.get(threadKey, STOP_DEQUEUE_EFFECT, entryKey(row));
  if ("error" in now && asked === null) {
    const reread = readAgain(run, now.error, "stop-unreadable");
    if (reread !== null) return reread;
  }
  if ("value" in now && now.value === null && asked === null) return null;
  const stop = "error" in now ? "unreadable" : (now.value ?? "lifted");

  const owner = await tryRead(() => readOwner(deps, scope, row.detail));
  if ("value" in owner && (owner.value === "other" || owner.value === "unsure")) {
    ctx.log.event("merge.queue_foreign", { head, stop, owner: owner.value });
    // Somebody else's decision. Followed as before, unless Hail has no part in it any more.
    if (stop !== "no-consent" && stop !== "shadow") return null;
    return { kind: "ignored", reason: stop, summary: "the queue entry is not known to be Hail's" };
  }
  if ("value" in owner && owner.value === "hail") {
    const sent = await remove(deps, ctx, scope, row, stop);
    if (sent === "not-owned") {
      return { kind: "ignored", reason: sent, summary: "the repository changed owner" };
    }
  }

  const gone = await tryRead(async () => (await queue.entry(pr)) === null);
  // Read after the entry: a queue drops an entry at the moment it merges it.
  const pull = await tryRead(() => host.prs.get(pr));
  if ("error" in gone || !gone.value || "error" in pull) {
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

/** The entry Hail made, as a ledger key: the same head may be queued again later. */
function entryKey(row: EffectRecord): string {
  const at = row.detail?.["enqueuedAt"];
  return `${row.head ?? row.key}:${typeof at === "string" ? at : ""}`;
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
  let lost = false;
  let changed: WriteModeChangedError | null = null;
  try {
    const done = await deps.effects.once(
      ctx.job.threadKey,
      STOP_DEQUEUE_EFFECT,
      entryKey(row),
      async () => {
        const grant = await ownership(deps, repo);
        if (!grant.allowed || grant.epoch !== epoch) {
          lost = true;
          throw new EffectNotSentError("the repository's ownership changed before the write");
        }
        if ((await readOwner(deps, scope, row.detail)) !== "hail") {
          throw new EffectNotSentError("the merge queue holds no entry of Hail's");
        }
        await leaveQueueAfterStop(host, pr, row, stop).catch((error: unknown) => {
          if (!(error instanceof WriteModeChangedError)) throw error;
          // Refused before it was sent, so the removal does not count as begun.
          changed = error;
          throw new EffectNotSentError(error.message, { cause: error });
        });
      },
      {
        lease: ctx.lease,
        head,
        probe: async () => ({ happened: isGone(await readOwner(deps, scope, row.detail)) }),
      },
    );
    if (!done.ran && done.leaseLost === true) throw new LeaseLostError();
  } catch (error) {
    if (lost) return "not-owned";
    // The job starts over and asks again, in the mode that holds then, whether the entry must go.
    if (changed !== null) throw changed;
    if (error instanceof LeaseLostError || isHostError(error, "rate_limited")) throw error;
    ctx.log.event("merge.queue_leave_failed", { head, stop });
  }
  return "asked";
}

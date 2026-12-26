import { RateLimitedError } from "../../core/types.js";
import type { EffectRecord, JsonObject } from "../../core/types.js";
import { RateLimited, isHostError } from "../../forge/types.js";
import type { MergeQueueEntry } from "../../forge/types.js";

import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { liveKeyOf, recordFact, standingRow } from "./effect.js";
import { MERGE_EFFECT, MERGE_READ_EFFECT } from "./mergeIo.js";
import { QUEUE_POLL_MS, RECHECK_MS, ended, followQueue } from "./mergeRun.js";
import type { MergeJob } from "./mergeRun.js";
import type { StageOutcome } from "./stageKit.js";

/** Whether a merge record says that Hail put the head into the merge queue and still follows it. */
export function isFollowed(row: Pick<EffectRecord, "state" | "detail">): boolean {
  const { state, detail } = row;
  return state === "confirmed" && detail?.["state"] === "requested" && detail["mode"] === "queue";
}

/** Whether an entry of Hail's may stand for this record: it follows one, or its request got no answer yet. */
export function mayHaveEntry(row: Pick<EffectRecord, "state" | "detail"> | null): boolean {
  return row !== null && (row.state === "attempted" || isFollowed(row));
}

/** When Hail queued the entry of this record, or "" when the record does not say. */
export function queuedAt(row: Pick<EffectRecord, "detail">): string {
  const at = row.detail?.["enqueuedAt"];
  return typeof at === "string" ? at : "";
}

/** How far Hail's clock and the code host's may be apart for one moment of queueing. */
const SAME_MOMENT_MS = 2 * 60_000;

/** What a merge record says about the entry Hail made. */
export type QueueRecord = Pick<EffectRecord, "head" | "key" | "detail">;

/** Whose entry stands in the merge queue: the one Hail made, somebody else's, or not certain. */
export type EntryOwner = "hail" | "other" | "unsure";

/**
 * Compares an entry the code host reports now with what Hail recorded when it
 * queued the pull request (`record`, the merge record). Pure.
 *
 * Invariant: `hail` needs both the account id and the entry itself to agree.
 * The account alone is not enough: a person may use the same account, or
 * queue the same commit again after Hail's entry left. The entry is told by
 * its id, or, where one of the two ids is missing, by the head and the time it
 * was queued. The recorded id decides before the head: Hail's own entry stays
 * Hail's when a code host keeps it after a push.
 */
export function ownerOfEntry(
  ownIds: readonly string[],
  entry: Pick<MergeQueueEntry, "id" | "headSha" | "enqueuedAt" | "enqueuedBy">,
  record: QueueRecord | null,
): EntryOwner {
  const detail = record?.detail;
  const by = entry.enqueuedBy?.id;
  if (by !== undefined && by !== "" && !ownIds.includes(by)) return "other";
  const recorded = detail?.["entryId"];
  if (typeof recorded === "string" && entry.id !== undefined && entry.id !== recorded) {
    return "other";
  }
  if (by === undefined || by === "") return "unsure";
  if (typeof recorded === "string" && entry.id === recorded) return "hail";
  if (record !== null && entry.headSha !== (record.head ?? record.key)) return "other";
  const at = detail?.["enqueuedAt"];
  const apart = Date.parse(entry.enqueuedAt ?? "") - Date.parse(typeof at === "string" ? at : "");
  return Math.abs(apart) <= SAME_MOMENT_MS ? "hail" : "unsure";
}

/** Whose entry is in the queue now, or null when there is none. Throws when it cannot be read. */
export async function readOwner(
  deps: Pick<HandlerDeps, "self">,
  scope: Scope,
  record: QueueRecord | null,
): Promise<EntryOwner | null> {
  const entry = (await scope.host.mergeQueue?.entry(scope.pr)) ?? null;
  if (entry === null) return null;
  return ownerOfEntry(deps.self(scope.repo.forgeId).accountIds, entry, record);
}

/** True when Hail's entry is certainly gone: the queue holds none, or somebody else's. */
export function isGone(owner: EntryOwner | null): boolean {
  return owner === null || owner === "other";
}

/**
 * What identifies the entry Hail just made, for its merge record. Empty when
 * the code host does not say, when it cannot be read, or when the entry is
 * another account's: then only the time is on record.
 */
export async function entryIdentity(
  deps: Pick<HandlerDeps, "self">,
  scope: Scope,
): Promise<JsonObject> {
  try {
    const entry = (await scope.host.mergeQueue?.entry(scope.pr)) ?? null;
    const by = entry?.enqueuedBy?.id;
    const own = by !== undefined && deps.self(scope.repo.forgeId).accountIds.includes(by);
    return own && entry?.id !== undefined ? { entryId: entry.id } : {};
  } catch {
    return {};
  }
}

/**
 * Settles a request to queue `head` that was never answered, when its entry
 * is there now: the record then says that Hail made it, and every stop and
 * hold treats it like any other entry of Hail's. Asked before those are
 * looked at, because they take out only what is on record.
 *
 * Invariant: the entry must be Hail's by account and by id or time
 * ({@link ownerOfEntry}), with the attempt as the time. Any other entry, none,
 * or one that cannot be read leaves the attempt as it is; the merge settles it
 * by reading and never asks twice.
 */
export async function claimUnanswered(
  deps: Pick<HandlerDeps, "self" | "effects" | "metrics">,
  scope: Scope,
  threadKey: string,
  head: string,
): Promise<void> {
  const queue = scope.host.mergeQueue;
  if (queue === undefined) return;
  const key = await liveKeyOf(deps, { threadKey, kind: MERGE_EFFECT, key: head });
  const row = await deps.effects.get(threadKey, MERGE_EFFECT, key);
  if (row?.state !== "attempted") return;
  const entry = await queue.entry(scope.pr).catch(() => null);
  if (entry === null) return;
  const detail = { enqueuedAt: row.updatedAt.toISOString(), absent: 0 };
  const own = deps.self(scope.repo.forgeId).accountIds;
  if (ownerOfEntry(own, entry, { key: head, head, detail }) !== "hail") return;
  await deps.effects.confirm(threadKey, MERGE_EFFECT, key, {
    ...detail,
    ...(entry.id === undefined ? {} : { entryId: entry.id }),
    mode: "queue",
    state: "requested",
  });
  await deps.effects.clearHead(threadKey, MERGE_READ_EFFECT, head);
  deps.metrics.inc("hail_merges_total", { mode: "queue", result: "requested" });
}

/**
 * How long a hold or a stop may stay unread before it counts as one. Taking
 * an entry out costs the queue a new batch, and one fault must not empty it.
 *
 * - An error that will be the same next time (forbidden, not found): two more
 *   reads, two seconds apart.
 * - Any other error (a 502, a timeout, the database): two minutes, with
 *   growing gaps.
 * - A rate limit: until its reset, but no longer than between two regular
 *   looks at an entry, which is how late Hail may notice a hold anyway when
 *   an event is lost.
 */
const LASTING_WINDOW_MS = 4_000;
const FAULT_WINDOW_MS = 2 * 60_000;
const LIMIT_WINDOW_MS = QUEUE_POLL_MS;
const REREAD_MS = 2_000;

/** When the code host lets Hail read again after a rate limit, or null for any other failure. */
function resetOf(error: unknown, now: number): number | null {
  if (error instanceof RateLimited || error instanceof RateLimitedError) {
    return error.resetAt.getTime();
  }
  return isHostError(error, "rate_limited") ? now + RECHECK_MS : null;
}

/** Effect kinds of the clocks of what could not be read: a hold, or consent and the kill switch. */
export const HOLD_UNREAD_CLOCK = "merge-queue-hold-unread";
export const STOP_UNREAD_CLOCK = "merge-queue-stop-unread";

/**
 * What to do after a hold or a stop could not be read: the outcome that reads
 * it again, or null when it now counts as a hold or a stop. How long it has
 * been unread comes from `clock` ({@link clockOf}); the caller stops that
 * clock when the read succeeds.
 */
export async function readAgain(
  run: Pick<MergeJob, "deps" | "scope" | "threadKey" | "head">,
  error: unknown,
  clock: string,
  enqueuedAt: string,
  reason: string,
): Promise<StageOutcome | null> {
  const { deps, threadKey, head } = run;
  const lasted = await clockOf(run, clock, enqueuedAt);
  const now = deps.clock.now().getTime();
  const reset = resetOf(error, now);
  const lasting = isHostError(error) && error.retryClass === "fatal";
  const window = reset !== null ? LIMIT_WINDOW_MS : lasting ? LASTING_WINDOW_MS : FAULT_WINDOW_MS;
  if (lasted >= window) return null;
  // Waiting as long as it has lasted doubles each gap: 2, 2, 4, 8, ... seconds.
  const gap = reset !== null ? reset - now : lasting ? 0 : lasted;
  const wait = Math.min(window - lasted, Math.max(REREAD_MS, gap));
  return ended(reason, "could not be read; reading it again", [
    followQueue(deps, threadKey, head, wait),
  ]);
}

/** Effect kinds of the clocks of an entry: key = the head and when it was queued, detail `{ at }`. */
export const NOT_LEFT_CLOCK = "merge-queue-not-left";
export const UNREADABLE_CLOCK = "merge-queue-unreadable";

/**
 * How long Hail tries to take an entry out, after a hold or a stop, before it says so. Short,
 * because the queue may merge at any moment; long enough for a second and a third try, so that one
 * failed request of the code host alarms nobody.
 */
export const TELL_AFTER_MS = 2 * RECHECK_MS;

/**
 * How long one state of an entry has lasted, from Hail's own record; the
 * first call starts the clock at zero.
 *
 * Invariant: the start never moves while the state lasts, however the look
 * that asks was queued: a comment or an edit replaces a planned look and
 * must not start the wait over. {@link stopClock} ends it.
 */
export async function clockOf(
  run: Pick<MergeJob, "deps" | "scope" | "threadKey" | "head">,
  kind: string,
  enqueuedAt: string,
): Promise<number> {
  const { deps, scope, threadKey, head } = run;
  const key = { threadKey, kind, key: `${head}:${enqueuedAt}`, head };
  const now = deps.clock.now();
  const at = (await standingRow(deps, scope, key))?.detail?.["at"];
  if (typeof at === "string") return Math.max(0, now.getTime() - Date.parse(at));
  await recordFact(deps, scope, key, { at: now.toISOString() });
  return 0;
}

/** Ends a clock: the state it measured is over. Costs one statement, also when none runs. */
export async function stopClock(
  run: Pick<MergeJob, "deps" | "threadKey" | "head">,
  kind: string,
): Promise<void> {
  await run.deps.effects.clearHead(run.threadKey, kind, run.head);
}

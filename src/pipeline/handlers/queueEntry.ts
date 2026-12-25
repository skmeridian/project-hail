import { RateLimitedError } from "../../core/types.js";
import type { EffectRecord, JsonObject } from "../../core/types.js";
import { RateLimited, isHostError } from "../../forge/types.js";
import type { MergeQueueEntry } from "../../forge/types.js";

import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { QUEUE_POLL_MS, RECHECK_MS, ended, followQueue } from "./mergeRun.js";
import type { MergeJob } from "./mergeRun.js";
import type { StageOutcome } from "./stageKit.js";

/** Whether a merge record says that Hail put the head into the merge queue and still follows it. */
export function isFollowed(row: Pick<EffectRecord, "state" | "detail">): boolean {
  const { state, detail } = row;
  return state === "confirmed" && detail?.["state"] === "requested" && detail["mode"] === "queue";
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

/** How often a hold or a stop is read before "cannot be read" counts as one, and how far apart. */
const READS = 3;
const REREAD_MS = 2_000;
/**
 * How long a rate limit may keep a hold or a stop unread. One burst must not
 * empty the merge queue, so Hail waits for the reset, but no longer than
 * between two regular looks at an entry: that is how late Hail may notice a
 * hold anyway when an event is lost.
 */
export const MAX_LIMIT_WAIT_MS = QUEUE_POLL_MS;

/** When the code host lets Hail read again after a rate limit, or null for any other failure. */
function resetOf(error: unknown, now: number): number | null {
  if (error instanceof RateLimited || error instanceof RateLimitedError) {
    return error.resetAt.getTime();
  }
  return isHostError(error, "rate_limited") ? now + RECHECK_MS : null;
}

/**
 * What to do after a hold or a stop could not be read: the outcome that reads
 * it again, or null when it now counts as a hold or a stop. The job carries
 * how often and since when, so nothing is kept in memory.
 */
export function readAgain(
  run: Pick<MergeJob, "deps" | "ctx" | "threadKey" | "head">,
  error: unknown,
  reason: string,
): StageOutcome | null {
  const { deps, ctx, threadKey, head } = run;
  const now = deps.clock.now().getTime();
  const { unreadCount, unreadSince } = ctx.job.payload;
  const since = typeof unreadSince === "number" ? unreadSince : now;
  const count = typeof unreadCount === "number" ? unreadCount : 0;
  const reset = resetOf(error, now);
  const left = since + MAX_LIMIT_WAIT_MS - now;
  if (left <= 0 || (reset === null && count + 1 >= READS)) return null;
  const wait = reset === null ? REREAD_MS : Math.min(left, Math.max(REREAD_MS, reset - now));
  const next = followQueue(deps, threadKey, head, wait);
  const unread = { unreadCount: reset === null ? count + 1 : count, unreadSince: since };
  return ended(reason, "could not be read; reading it again", [
    { ...next, payload: { ...next.payload, ...unread } },
  ]);
}

/** What a job hands on when a hold or a stop already counts as unreadable, so the wait does not start over. */
export function unreadSoFar(run: Pick<MergeJob, "ctx">): JsonObject {
  const { unreadCount, unreadSince } = run.ctx.job.payload;
  return {
    ...(typeof unreadCount === "number" ? { unreadCount } : {}),
    ...(typeof unreadSince === "number" ? { unreadSince } : {}),
  };
}

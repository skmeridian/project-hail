import type { Readable } from "../types.js";
import type { MergeConfig, QueueFailure } from "./types.js";

/** A queue entry Hail is tracking: which head it enqueued, and when. */
export interface TrackedQueueEntry {
  readonly head: string;
  readonly enqueuedAt: Date;
  /**
   * How many observations in a row found no queue entry while the pull
   * request was still open at this head. Stored with the tracked entry and
   * reset to 0 by any observation that finds the entry. Absent means 0.
   */
  readonly absentObservations?: number;
}

/** A fresh look at the pull request and its queue entry. */
export interface QueueObservation {
  readonly pr: Readable<{ readonly state: "open" | "closed" | "merged"; readonly headSha: string }>;
  /** The queue entry, or null when the pull request is not in the queue. */
  readonly entry: Readable<{
    readonly state:
      "queued" | "awaiting_checks" | "mergeable" | "unmergeable" | "locked" | "unknown";
    readonly headSha: string;
  } | null>;
  /**
   * The pull request read AGAIN, after the queue entry was read. Needed only
   * when `entry` is null: a queue removes the entry at the moment it merges,
   * so "open" read before and "no entry" read after is what a successful
   * merge looks like too. Without this re-read a missing entry decides nothing.
   */
  readonly prAfter?: Readable<{
    readonly state: "open" | "closed" | "merged";
    readonly headSha: string;
  }>;
}

/**
 * What became of a tracked queue entry.
 *
 * - `waiting`: still queued; nothing to do.
 * - `merged`: done. `atTrackedHead` false means something else merged it.
 * - `evicted`: the queue dropped or rejected it. Record `failure`, post one
 *   notice, dequeue first when `dequeue` is true. Terminal for this head.
 * - `stuck`: queued for too long. Post one notice and keep tracking.
 * - `superseded`: the head moved; this entry no longer matters.
 * - `closed`: the pull request was closed without merging.
 * - `unknown`: a read failed, or the entry is missing and that is not yet
 *   established; look again later. Never a reason to enqueue again. With
 *   `absentObservations`, store that count on the tracked entry.
 */
export type QueueStep =
  | { readonly kind: "waiting" }
  | { readonly kind: "merged"; readonly atTrackedHead: boolean }
  | { readonly kind: "evicted"; readonly failure: QueueFailure; readonly dequeue: boolean }
  | { readonly kind: "stuck"; readonly reason: "queue-stuck" }
  | { readonly kind: "superseded"; readonly dequeue: boolean }
  | { readonly kind: "closed" }
  | { readonly kind: "unknown"; readonly absentObservations?: number };

/** Observations in a row without a queue entry that make an eviction. */
export const ABSENT_OBSERVATIONS_TO_EVICT = 2;

/**
 * The next step for a tracked merge-queue entry.
 *
 * Invariants:
 * - Eviction produces a failure fact bound to the head. Planning refuses to
 *   enqueue that head again, so a pull request the queue keeps rejecting is
 *   not fed back to it in a loop; only a new head or a person clears it.
 * - An entry older than `queueStuckAfterMs` is reported, not waited on forever.
 * - An unreadable observation changes nothing.
 * - A missing queue entry is "unknown" first, never an eviction by itself:
 *   the pull request is read again (it may just have merged, been closed or
 *   moved), and only a second observation in a row, on a later look, that
 *   still finds it open at the tracked head with no entry records a failure.
 */
export function nextQueueStep(
  tracked: TrackedQueueEntry,
  seen: QueueObservation,
  now: Date,
  config: Pick<MergeConfig, "queueStuckAfterMs">,
): QueueStep {
  if (!seen.pr.ok) return { kind: "unknown" };
  const pr = seen.pr.value;
  if (pr.state === "merged") return { kind: "merged", atTrackedHead: pr.headSha === tracked.head };
  if (pr.state === "closed") return { kind: "closed" };
  if (!seen.entry.ok) return { kind: "unknown" };
  const entry = seen.entry.value;
  if (pr.headSha !== tracked.head) return { kind: "superseded", dequeue: entry !== null };
  if (entry === null) {
    const after = seen.prAfter;
    if (after === undefined || !after.ok) return { kind: "unknown" };
    if (after.value.state === "merged") {
      return { kind: "merged", atTrackedHead: after.value.headSha === tracked.head };
    }
    if (after.value.state === "closed") return { kind: "closed" };
    if (after.value.headSha !== tracked.head) return { kind: "superseded", dequeue: false };
    const before = tracked.absentObservations ?? 0;
    const absent = (Number.isSafeInteger(before) && before > 0 ? before : 0) + 1;
    if (absent < ABSENT_OBSERVATIONS_TO_EVICT)
      return { kind: "unknown", absentObservations: absent };
    return {
      kind: "evicted",
      failure: { head: tracked.head, reason: "queue-evicted" },
      dequeue: false,
    };
  }
  if (entry.state === "unmergeable" || entry.headSha !== tracked.head) {
    const reason = entry.state === "unmergeable" ? "queue-unmergeable" : "queue-entry-wrong-head";
    return { kind: "evicted", failure: { head: tracked.head, reason }, dequeue: true };
  }
  const age = now.getTime() - tracked.enqueuedAt.getTime();
  if (Number.isNaN(age) || age >= Math.max(0, config.queueStuckAfterMs)) {
    return { kind: "stuck", reason: "queue-stuck" };
  }
  return { kind: "waiting" };
}

/**
 * What the host does before it pushes to a pull request's branch.
 *
 * Invariant: Hail never pushes to a branch whose pull request sits in the
 * merge queue. It dequeues first; when it cannot tell, it does not push.
 */
export function beforePush(
  entry: QueueObservation["entry"],
): "push" | "dequeue-then-push" | "do-not-push" {
  if (!entry.ok) return "do-not-push";
  return entry.value === null ? "push" : "dequeue-then-push";
}

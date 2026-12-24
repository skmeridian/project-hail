import type { Readable } from "../types.js";
import type { MergeConfig, QueueFailure } from "./types.js";

/** A queue entry Hail is tracking: which head it enqueued, and when. */
export interface TrackedQueueEntry {
  readonly head: string;
  readonly enqueuedAt: Date;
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
 * - `unknown`: a read failed; look again later. Never a reason to enqueue again.
 */
export type QueueStep =
  | { readonly kind: "waiting" }
  | { readonly kind: "merged"; readonly atTrackedHead: boolean }
  | { readonly kind: "evicted"; readonly failure: QueueFailure; readonly dequeue: boolean }
  | { readonly kind: "stuck"; readonly reason: "queue-stuck" }
  | { readonly kind: "superseded"; readonly dequeue: boolean }
  | { readonly kind: "closed" }
  | { readonly kind: "unknown" };

/**
 * The next step for a tracked merge-queue entry.
 *
 * Invariants:
 * - Eviction produces a failure fact bound to the head. Planning refuses to
 *   enqueue that head again, so a pull request the queue keeps rejecting is
 *   not fed back to it in a loop; only a new head or a person clears it.
 * - An entry older than `queueStuckAfterMs` is reported, not waited on forever.
 * - An unreadable observation changes nothing.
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

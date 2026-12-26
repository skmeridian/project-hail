import type { JobKind } from "../../core/types.js";
import type { Readable, StopKind } from "../types.js";
import type { MergeMode } from "./types.js";

/**
 * What the forge said to the merge (or arm, or enqueue) call.
 *
 * `unknown` is the important one: the request was sent and no usable answer
 * came back (a timeout, a dropped connection, a server error). The write may
 * or may not have happened. It is not a failure and must not be retried blind.
 */
export type MergeCallOutcome =
  | { readonly kind: "ok"; readonly mergeCommit?: string }
  | {
      readonly kind: "rejected";
      readonly code:
        | "head-mismatch"
        | "conflict"
        | "not-mergeable"
        | "protected-branch-refused"
        | "forbidden"
        | "not-found"
        | "other";
    }
  | { readonly kind: "rate-limited" }
  | { readonly kind: "unknown" };

/** The pull request as re-read after the call. */
export interface MergeAfter {
  readonly state: "open" | "closed" | "merged";
  readonly headSha: string;
  readonly mergeCommit?: string;
  readonly inQueue?: boolean;
  readonly autoMergeArmed?: boolean;
}

/** What the call was meant to do. */
export interface MergeAttempt {
  readonly expectedHead: string;
  readonly mode: Exclude<MergeMode, "dry-run">;
  /** Confirmation reads already made for this attempt, not counting this one. */
  readonly readsDone: number;
  /** Confirmation reads allowed before an unconfirmed attempt is given up on. */
  readonly maxReads: number;
}

/**
 * What actually happened, and what to do with the effect record.
 *
 * - `merged` / `requested`: confirmed by the re-read. Mark the effect confirmed.
 * - `not-merged`: confirmed not applied. Release the effect; `stop` says what
 *   the loop does next and `notify` whether a person is told.
 * - `unconfirmed`: not known yet. Keep the effect as attempted, read again
 *   later, and do not call the forge again.
 * - `merged-other-head`: the pull request is merged, but not at the commit
 *   this attempt was for. Always told to a person.
 */
export type MergeOutcome =
  | { readonly kind: "merged"; readonly mergeCommit: string | null }
  | { readonly kind: "requested"; readonly what: "armed" | "enqueued" | "marked-ready" }
  | {
      readonly kind: "not-merged";
      readonly reason: string;
      readonly stop: StopKind;
      readonly routeTo?: JobKind;
      readonly notify: boolean;
    }
  | { readonly kind: "unconfirmed"; readonly reason: string }
  | { readonly kind: "merged-other-head"; readonly head: string };

function notMerged(
  reason: string,
  stop: StopKind,
  notify: boolean,
  routeTo?: JobKind,
): MergeOutcome {
  return {
    kind: "not-merged",
    reason,
    stop,
    notify,
    ...(routeTo === undefined ? {} : { routeTo }),
  };
}

function rejected(code: Extract<MergeCallOutcome, { kind: "rejected" }>["code"]): MergeOutcome {
  switch (code) {
    case "head-mismatch":
      return notMerged("head-moved", "skip", false);
    case "conflict":
      return notMerged("conflict", "route", false, "run.resolve-conflict");
    case "not-mergeable":
      return notMerged("forge-not-mergeable", "refuse", true);
    case "protected-branch-refused":
      return notMerged("forge-protection-refused", "refuse", true);
    case "forbidden":
      return notMerged("forge-forbidden", "refuse", true);
    case "not-found":
      return notMerged("forge-not-found", "refuse", true);
    case "other":
      return notMerged("merge-rejected", "refuse", true);
  }
}

/**
 * Works out what a merge attempt did, from the call's answer and a fresh
 * read of the pull request made after it.
 *
 * Invariants:
 * - The re-read decides. A pull request read as merged at the expected head
 *   is merged, whatever the call said; one read as still open was not merged
 *   by a call that reported success until a later read confirms it.
 * - An unknown call outcome is settled by reading, never by calling again.
 *   While it cannot be settled the result is `unconfirmed`.
 * - A definite rejection or rate limit counts when the read shows nothing
 *   else, or when there is no read: nothing was written. A merge that the read
 *   shows and an entry already in the merge queue are followed, whatever the
 *   call said.
 * - A merge at any other commit than the expected one is never reported as success.
 */
export function interpretMergeResult(
  before: MergeAttempt,
  call: MergeCallOutcome,
  after: Readable<MergeAfter>,
): MergeOutcome {
  if (!after.ok) {
    if (call.kind === "rate-limited") return notMerged("rate-limited", "retry", false);
    // A queue refuses what it already holds, so its refusal is final only once the entry was looked for.
    return call.kind === "rejected" && before.mode !== "queue"
      ? rejected(call.code)
      : { kind: "unconfirmed", reason: "re-read-failed" };
  }
  const pr = after.value;
  if (pr.state === "merged") {
    if (pr.headSha !== before.expectedHead) return { kind: "merged-other-head", head: pr.headSha };
    const fromCall = call.kind === "ok" ? call.mergeCommit : undefined;
    return { kind: "merged", mergeCommit: pr.mergeCommit ?? fromCall ?? null };
  }
  if (pr.state === "closed") return notMerged("closed", "skip", false);
  if (pr.headSha !== before.expectedHead) return notMerged("head-moved", "skip", false);
  // Open, at the expected head. What stands on the code host outranks a refusal: "already queued" is one.
  if (before.mode === "auto-merge" && pr.autoMergeArmed === true)
    return { kind: "requested", what: "armed" };
  if (before.mode === "queue" && pr.inQueue === true)
    return { kind: "requested", what: "enqueued" };
  if (call.kind === "rejected") return rejected(call.code);
  if (call.kind === "rate-limited") return notMerged("rate-limited", "retry", false);

  // The call either reported success or did not answer.
  if (before.mode === "manual" && call.kind === "ok")
    return { kind: "requested", what: "marked-ready" };

  const readsLeft = before.readsDone + 1 < Math.max(1, before.maxReads);
  if (readsLeft) {
    return {
      kind: "unconfirmed",
      reason: call.kind === "ok" ? "not-visible-yet" : "outcome-unknown",
    };
  }
  // Every read found the pull request open and unchanged. Whether the call said "ok" or said
  // nothing, the forge may still apply it late; sending the merge again on the strength of a
  // few quiet reads would be a blind retry. A person decides: stop with one notice.
  return notMerged(
    call.kind === "ok" ? "merge-unconfirmed" : "merge-outcome-unknown",
    "refuse",
    true,
  );
}

/** The state of the merge's effect record when a job picks it up. */
export type MergeEffectState = "absent" | "reserved" | "attempted" | "confirmed";

/**
 * What a job does given the effect record it finds for (thread, head, merge).
 *
 * Invariant: once a merge call has been sent (`attempted`), no job sends
 * another for the same head until a read has shown the first did not apply.
 * That holds across crashes, retries and duplicated jobs.
 */
export function resumeMerge(state: MergeEffectState): "plan" | "confirm-by-read" | "done" {
  switch (state) {
    case "absent":
    case "reserved":
      return "plan";
    case "attempted":
      return "confirm-by-read";
    case "confirmed":
      return "done";
  }
}

import { isJobKind } from "./types.js";
import type { Lease, NewJob, Outcome } from "./types.js";

/**
 * A handler's outcome together with the jobs that continue the thread. The
 * worker records both as one step, so a thread can never be left finished
 * with nothing queued behind it.
 */
export interface OutcomeWithFollowUps extends Outcome {
  readonly followUps?: readonly NewJob[];
}

/**
 * The store call that ends a job and enqueues its follow-ups in ONE
 * transaction (an outbox). Either both happen or neither does. A store that
 * offers it is used; see {@link JobLeaseStore} for what happens otherwise.
 */
export interface OutboxJobStore {
  /** Like `JobStore.finish`, plus the enqueues. @returns false when the lease is lost; nothing is enqueued then. */
  finishWithFollowUps(
    lease: Lease,
    outcome: Outcome,
    followUps: readonly NewJob[],
  ): Promise<boolean>;
}

const OUTCOME_KINDS: readonly string[] = ["done", "failed", "superseded", "ignored"];

/**
 * True when a handler's return value is a well-formed {@link Outcome}. A
 * verdict is never inferred: anything else is treated as a handler bug, not
 * as success.
 */
export function isOutcome(value: unknown): value is Outcome {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { kind?: unknown; summary?: unknown };
  return (
    typeof candidate.kind === "string" &&
    OUTCOME_KINDS.includes(candidate.kind) &&
    typeof candidate.summary === "string"
  );
}

function isNewJob(value: unknown): value is NewJob {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate["kind"] === "string" &&
    isJobKind(candidate["kind"]) &&
    typeof candidate["dedupeKey"] === "string" &&
    typeof candidate["threadKey"] === "string" &&
    typeof candidate["payload"] === "object" &&
    candidate["payload"] !== null
  );
}

/**
 * Splits a handler's return value into the outcome to store and the
 * follow-up jobs, or returns null when it is not well formed. The stored
 * outcome never carries the follow-ups.
 */
export function splitOutcome(
  value: unknown,
): { readonly outcome: Outcome; readonly followUps: readonly NewJob[] } | null {
  if (!isOutcome(value)) return null;
  const { followUps, ...outcome } = value as OutcomeWithFollowUps;
  if (followUps === undefined) return { outcome, followUps: [] };
  if (!Array.isArray(followUps) || !followUps.every(isNewJob)) return null;
  return { outcome, followUps };
}

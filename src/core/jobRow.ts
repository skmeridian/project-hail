import { isJobKind } from "./types.js";
import type { ClaimedJob, Job, JobState, JsonObject, Lease, Outcome } from "./types.js";
import type { ClaimStopReason, ExhaustedReason } from "./storeTypes.js";
import type { OutcomeBlocker } from "./types.js";

/** The column list every job read uses, so a row always maps the same way. */
export const JOB_COLUMNS = `
  id::text AS id, kind, dedupe_key, thread_key, payload, state, attempts, lease_token,
  available_at, claimed_by, claimed_at, heartbeat_at, last_activity_at, finished_at,
  error, outcome, delivery_id, created_at, age_from`;

/** A job row as the driver returns it for {@link JOB_COLUMNS}. */
export interface JobRow {
  readonly id: string;
  readonly kind: string;
  readonly dedupe_key: string;
  readonly thread_key: string;
  readonly payload: unknown;
  readonly state: JobState;
  readonly attempts: number;
  readonly lease_token: string | null;
  /** Only on claim results: the step's claim budget total after this claim. */
  readonly claims?: number | null;
  readonly available_at: Date;
  readonly claimed_by: string | null;
  readonly claimed_at: Date | null;
  readonly heartbeat_at: Date | null;
  readonly last_activity_at: Date | null;
  readonly finished_at: Date | null;
  readonly error: string | null;
  readonly outcome: unknown;
  readonly delivery_id: string | null;
  readonly created_at: Date;
  readonly age_from: Date | null;
}

const OUTCOME_KINDS: readonly string[] = ["done", "failed", "superseded", "ignored"];

/** True for a plain JSON object (not an array, not null). */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a `jsonb` column as a JSON object; anything else becomes an empty object. */
export function asJsonObject(value: unknown): JsonObject {
  return isRecord(value) ? (value as JsonObject) : {};
}

function parseBlockers(value: unknown): OutcomeBlocker[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const blockers: OutcomeBlocker[] = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry["id"] !== "string") continue;
    const detail = entry["detail"];
    blockers.push(typeof detail === "string" ? { id: entry["id"], detail } : { id: entry["id"] });
  }
  return blockers;
}

/**
 * Reads a stored outcome back as data. A value that is not a well-formed
 * outcome yields null: the typed result is never guessed from a damaged
 * column, and never from the human-readable error text.
 */
export function parseOutcome(value: unknown): Outcome | null {
  if (!isRecord(value)) return null;
  const kind = value["kind"];
  const summary = value["summary"];
  if (typeof kind !== "string" || !OUTCOME_KINDS.includes(kind)) return null;
  if (typeof summary !== "string") return null;
  const reason = value["reason"];
  const waitedFor = value["waitedFor"];
  const blockers = parseBlockers(value["blockers"]);
  return {
    kind: kind as Outcome["kind"],
    summary,
    ...(typeof reason === "string" ? { reason } : {}),
    ...(blockers !== undefined ? { blockers } : {}),
    ...(typeof waitedFor === "string" ? { waitedFor } : {}),
  };
}

/**
 * Maps a row to a job, or null for a row whose kind this version does not
 * know (written by a newer version during a rolling upgrade). Such rows are
 * invisible here rather than mistyped; they are never claimed by this version.
 */
export function rowToJob(row: JobRow): Job | null {
  if (!isJobKind(row.kind)) return null;
  return {
    id: row.id,
    kind: row.kind,
    dedupeKey: row.dedupe_key,
    threadKey: row.thread_key,
    payload: asJsonObject(row.payload),
    state: row.state,
    attempts: row.attempts,
    availableAt: row.available_at,
    claimedBy: row.claimed_by,
    claimedAt: row.claimed_at,
    heartbeatAt: row.heartbeat_at,
    lastActivityAt: row.last_activity_at,
    finishedAt: row.finished_at,
    error: row.error,
    outcome: parseOutcome(row.outcome),
    deliveryId: row.delivery_id,
    createdAt: row.created_at,
    ...(row.age_from === null ? {} : { ageFrom: row.age_from }),
  };
}

/**
 * Builds the claimed job and its fenced lease from the row a claim returned.
 * The lease carries the token generated for this claim, so a lease from an
 * earlier claim can never match a later one, even one made by the same worker
 * after the attempt was refunded.
 */
export function rowToClaimed(row: JobRow): ClaimedJob | null {
  const job = rowToJob(row);
  if (job === null || row.claimed_by === null || row.lease_token === null) return null;
  return {
    job,
    lease: {
      jobId: row.id,
      workerId: row.claimed_by,
      attempt: row.attempts,
      token: row.lease_token,
    },
  };
}

/**
 * The parameters of the lease fence, or null for a lease that can match no
 * row: a malformed job id, or no token. This store issues a token with every
 * claim, so a lease without one is never honoured.
 */
export function fenceParams(lease: Lease): readonly [string, string, string] | null {
  if (!isJobId(lease.jobId) || lease.token === undefined || lease.token === "") return null;
  return [lease.jobId, lease.workerId, lease.token];
}

/** True when `value` can be a job id (a decimal integer); anything else matches no row. */
export function isJobId(value: string): boolean {
  return /^\d{1,18}$/.test(value);
}

/** Longest error text stored in the `error` column; longer text is cut. */
export const MAX_ERROR_CHARS = 4_000;

/** Bounds human-readable error text before it is stored. */
export function clipError(text: string): string {
  return text.length <= MAX_ERROR_CHARS ? text : `${text.slice(0, MAX_ERROR_CHARS - 1)}…`;
}

/** Reason code of a job ended because a queued twin already carries its work. */
export const REASON_QUEUED_TWIN = "queued-twin";

/** Reason code of a job ended because it was re-queued "not now" too many times. */
export const REASON_REQUEUE_LIMIT = "requeue-limit" satisfies ExhaustedReason;

/** The outcome stored when a job cannot go back to the queue because a queued twin holds its key. */
export function twinOutcome(): Outcome {
  return {
    kind: "superseded",
    summary: "superseded: a queued job with the same dedupe key carries this work",
    reason: REASON_QUEUED_TWIN,
  };
}

/** Reason code of a job stopped at claim because its attempts were used up. */
export const REASON_ATTEMPTS_EXHAUSTED = "attempts-exhausted" satisfies ClaimStopReason;

/** Reason code of a job stopped at claim because earlier claims of its step kept ending without a word. */
export const REASON_CLAIMS_ABANDONED = "claims-abandoned" satisfies ClaimStopReason;

/** The outcome stored when a claim stops a job instead of handing it out. */
export function exhaustedOutcome(reason: ClaimStopReason, limit: number): Outcome {
  const summary =
    reason === REASON_ATTEMPTS_EXHAUSTED
      ? `stopped: all ${String(limit)} attempts were used without the job finishing`
      : `stopped: ${String(limit)} claims of this step at this commit ended without an answer from the worker`;
  return { kind: "failed", summary, reason };
}

/** The outcome of a waiting job whose kind this version of Hail no longer has. */
export function retiredOutcome(): Outcome {
  return {
    kind: "failed",
    summary: "ended: this version of Hail no longer has jobs of this kind, and needs none",
    reason: "kind-retired",
  };
}

/** The outcome stored when a job is superseded on purpose. */
export function supersededOutcome(reason: string): Outcome {
  return { kind: "superseded", summary: clipError(`superseded: ${reason}`), reason };
}

/** The outcome stored when "not now" repeated past the bound and the job is stopped instead. */
export function requeueLimitOutcome(lastReason: string, limit: number): Outcome {
  return {
    kind: "failed",
    summary: clipError(
      `stopped after ${String(limit)} deferrals without progress (last reason: ${lastReason})`,
    ),
    reason: REASON_REQUEUE_LIMIT,
    waitedFor: lastReason,
  };
}

/**
 * The queue state a finished job lands in. Only an outcome of kind `failed`
 * is a `failed` row: a superseded or ignored job did nothing wrong, so it
 * ends `done` and the typed outcome says why.
 */
export function terminalState(outcome: Outcome): Extract<JobState, "done" | "failed"> {
  return outcome.kind === "failed" ? "failed" : "done";
}

import type { GenerationState } from "./generation.js";
import type { HealthReport } from "./health.js";

/** One worker generation as stored in `worker_generation`. */
export interface GenerationRecord {
  /** Store-assigned, increasing identifier. */
  readonly id: string;
  /** Name of the supervisor that owns the generation (one per supervised worker on a host). */
  readonly supervisor: string;
  /** The host the process runs on; only that host may signal it. */
  readonly host: string;
  /** Build version the generation was started from. */
  readonly version: string;
  readonly state: GenerationState;
  /** Process id on `host`, or null before the spawn. */
  readonly pid: number | null;
  readonly startedAt: Date;
  readonly stateChangedAt: Date;
  /** Last time the worker checked in; tells a live worker from a vanished one. */
  readonly heartbeatAt: Date | null;
  /** What the worker reported while it was probed, or null when it never reported. */
  readonly health: HealthReport | null;
  /** Set when the generation reached a terminal state. */
  readonly finishedAt: Date | null;
  readonly exitCode: number | null;
  /** Why the generation was rejected or ended, in words safe to show an operator. */
  readonly reason: string | null;
}

/** Input for {@link GenerationStore.create}. */
export type NewGeneration = Pick<GenerationRecord, "supervisor" | "host" | "version">;

/** Facts recorded together with a state change. Absent fields keep their stored value. */
export interface GenerationPatch {
  readonly pid?: number;
  readonly exitCode?: number;
  readonly reason?: string;
}

/** Filter for {@link GenerationStore.list}. */
export interface GenerationFilter {
  readonly supervisor?: string;
  readonly states?: readonly GenerationState[];
  readonly limit?: number;
}

/**
 * The part of the generation store a worker uses. It is all a worker
 * generation needs to follow the drain protocol and to be probed.
 */
export interface GenerationCheckIn {
  /**
   * Records that the worker is alive and returns its generation's state, or
   * null when the generation is unknown.
   */
  checkIn(id: string): Promise<GenerationState | null>;

  /**
   * Stores the worker's health report. Applies only before the generation is
   * live (`starting` or `probing`), so a worker that reports before the
   * supervisor recorded the spawn is still heard, and a late report can never
   * rewrite what a generation was promoted on. @returns false when ignored.
   */
  reportHealth(id: string, report: HealthReport): Promise<boolean>;
}

/**
 * Store for worker generations. Generations live in Postgres so any process
 * (`hail status`, a restarted supervisor) can see which one is live and which
 * are draining; the supervisor keeps no state that a restart would lose.
 */
export interface GenerationStore extends GenerationCheckIn {
  /** Records a generation in state `starting`, before its process is created. */
  create(input: NewGeneration): Promise<GenerationRecord>;

  /**
   * Moves a generation from `from` to `to`, compare-and-set on `from`.
   * @returns false when the stored state was not `from` (nothing is written).
   * @throws when the state machine has no direct move from `from` to `to`.
   */
  transition(
    id: string,
    from: GenerationState,
    to: GenerationState,
    patch?: GenerationPatch,
  ): Promise<boolean>;

  get(id: string): Promise<GenerationRecord | null>;

  /** Generations, newest first. */
  list(filter?: GenerationFilter): Promise<GenerationRecord[]>;

  /** Deletes terminal generations that finished before `before`, at most `limit`. @returns how many. */
  pruneFinished(before: Date, limit: number): Promise<number>;
}

/** How a reload request ended. */
export type ReloadOutcome = "promoted" | "rejected";

/** A request to roll a supervisor's worker to a new generation, made by `hail reload`. */
export interface ReloadRequest {
  readonly id: string;
  /** The supervisor the request is addressed to. */
  readonly supervisor: string;
  /** Who asked, for the audit trail (an operator name or a tool name, never a credential). */
  readonly requestedBy: string;
  readonly requestedAt: Date;
  /** Null while the request is pending. */
  readonly completedAt: Date | null;
  readonly outcome: ReloadOutcome | null;
  /** The generation the reload produced, when one was created. */
  readonly generationId: string | null;
  readonly detail: string | null;
}

/** How a supervisor answers reload requests. */
export interface ReloadCompletion {
  readonly outcome: ReloadOutcome;
  readonly generationId: string | null;
  readonly detail: string | null;
}

/**
 * Reload requests as rows. A row works on every platform, including Windows
 * where there is no reload signal, and lets the requester read the outcome.
 */
export interface ReloadRequestStore {
  /** Records a pending request. */
  request(input: { supervisor: string; requestedBy: string }): Promise<ReloadRequest>;

  /** Pending requests for one supervisor, oldest first. Reading does not consume them. */
  pending(supervisor: string): Promise<ReloadRequest[]>;

  /**
   * Completes the given requests that are still pending. Idempotent: a request
   * is completed once, by the first caller. @returns how many were completed.
   */
  complete(ids: readonly string[], completion: ReloadCompletion): Promise<number>;

  get(id: string): Promise<ReloadRequest | null>;

  /** Deletes completed requests older than `before`, at most `limit`. @returns how many. */
  pruneCompleted(before: Date, limit: number): Promise<number>;
}

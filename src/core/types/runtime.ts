import type { ClaimedJob, Job, JobKind, Lease, Outcome } from "./jobs.js";
import type { JsonValue } from "./json.js";

/** Structured fields of a log event. Values are redacted by the logger before output. */
export type LogFields = Readonly<Record<string, JsonValue | Date | undefined>>;

/**
 * Structured logging. Event names are dotted lowercase (`job.done`,
 * `gate.blocked`, `ai.skipped`) and are a stable contract. A logger never
 * writes a secret: implementations pass every value through redaction.
 */
export interface Logger {
  /** Emits one event. */
  event(name: string, fields?: LogFields): void;
  /** Returns a logger that adds `fields` to every event. */
  child(fields: LogFields): Logger;
}

/** Cancels a timer started through {@link Clock.setTimer}. */
export interface TimerHandle {
  cancel(): void;
}

/**
 * The only source of time. Code that needs "now", a delay or a timer takes a
 * clock so tests are deterministic and no test sleeps.
 */
export interface Clock {
  now(): Date;
  /** Resolves after `ms`, or rejects with the signal's reason when aborted first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Calls `fn` once after `ms` unless cancelled. Timers never hold state needed for correctness. */
  setTimer(fn: () => void, ms: number): TimerHandle;
}

/** What a handler is given for one job. */
export interface HandlerContext {
  readonly job: Job;
  /** The fenced lease; passed to anything that writes on the job's behalf. */
  readonly lease: Lease;
  /**
   * Proves the job is still owned and alive. Throws `LeaseLostError` when the
   * lease is gone; the handler must then stop without further side effects.
   */
  heartbeat(): Promise<void>;
  /** Notes that the work made progress (agent output). Cheap; safe to call often. */
  activity(): void;
  readonly log: Logger;
  /** Aborted on shutdown, supersede or lease loss. Handlers pass it to every long operation. */
  readonly signal: AbortSignal;
  readonly clock: Clock;
  /**
   * True when a transient failure of this attempt ends the job as failed. For
   * a step that must not turn finished work into a failure. Absent: not known.
   */
  readonly lastAttempt?: boolean;
}

/**
 * A job handler. It returns a typed {@link Outcome}; it throws only for
 * conditions the worker classifies by error type (`TransientError`,
 * `RateLimitedError`, `RunnersPausedError`, `SupersededError`). A handler
 * must not assume a long-lived process or any memory shared with another job.
 */
export type Handler = (ctx: HandlerContext) => Promise<Outcome>;

/** Maps job kinds to handlers. Composition code fills it; the worker only reads it. */
export interface HandlerRegistry {
  /** Registers the handler for a kind. Throws if the kind already has one. */
  register(kind: JobKind, handler: Handler): void;
  /** The handler for a kind, or undefined when this worker does not run it. */
  get(kind: JobKind): Handler | undefined;
  /** Kinds with a handler, for building the claim filter. */
  kinds(): readonly JobKind[];
}

/** How the worker process runs. `once` and `drain` exist for cron, serverless and container jobs. */
export type WorkerMode = "loop" | "once" | "drain";

/**
 * Called after a job was durably recorded as failed, for metrics and logs.
 * Not called for superseded or ignored jobs. The one notice of a failure is
 * NOT posted from here: it is a job the store enqueues in the same
 * transaction as the failure (`FailOptions.followUps`), because a hook that
 * runs after the write is lost by a crash between the two.
 */
export type JobErrorHook = (claimed: ClaimedJob, outcome: Outcome, error: unknown) => Promise<void>;

/** What one tick task did, for the `tick.done` log event. */
export interface TickResult {
  readonly summary: string;
  /** Counters such as `reaped` or `removedBytes`. */
  readonly counts?: Readonly<Record<string, number>>;
}

/** Dependencies handed to a tick task. */
export interface TickContext {
  readonly log: Logger;
  readonly clock: Clock;
  readonly signal: AbortSignal;
}

/**
 * A unit of scheduled work run by `hail tick` (reaping stale leases, garbage
 * collection, polling, silence sweeps, breaker probes). A task is idempotent
 * and safe to run late, twice or concurrently on several hosts, because an
 * external timer drives it and no in-process timer is trusted.
 */
export interface TickTask {
  /** Stable dotted lowercase name, such as `queue.reap` or `gc.sweep`. */
  readonly id: string;
  /** The capabilities the task needs; a host without them skips it. */
  readonly needs: readonly ("workspace" | "agent")[];
  run(ctx: TickContext): Promise<TickResult>;
}

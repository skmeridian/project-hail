import type { JobKind } from "./jobs.js";
import type { JsonObject, JsonValue } from "./json.js";

/**
 * Where a thread is in the loop. The phase is a cache of derived state for
 * dashboards and routing hints. It is never the authority for a guard: a guard
 * reads the fact it needs fresh at the point of use.
 */
export type ThreadPhase =
  "idle" | "fixing" | "internal-review" | "external-review" | "blocked" | "done";

/** One pull request (or issue) the bot has seen. */
export interface Thread {
  /** `<slug>#<n>` on the default forge, `<slug>#<n>@<forgeId>` elsewhere. */
  readonly threadKey: string;
  /** Repository slug in the code host's own form. */
  readonly repo: string;
  /** Pull request number. */
  readonly pr: number;
  /**
   * Review/fix round counter. Starts at 0 and only grows. A round is counted
   * only when a verdict was recorded or a run handed back through the
   * compare-and-set in {@link ThreadStore.beginCycle}; a run that failed or
   * hung produced nothing and is not a round (see {@link fixRounds}).
   */
  readonly cycle: number;
  readonly phase: ThreadPhase;
  /** The last head commit the bot acted on, or null before the first read. */
  readonly headSha: string | null;
  readonly updatedAt: Date;
}

/** Optional preconditions for {@link ThreadStore.setPhase}; every given field must match the row. */
export interface PhaseGuard {
  readonly cycle?: number;
  readonly headSha?: string;
}

/** Filter for {@link ThreadStore.list}. */
export interface ThreadFilter {
  readonly repo?: string;
  readonly phases?: readonly ThreadPhase[];
  readonly limit?: number;
}

/**
 * Per-thread state. Writes that could race are compare-and-set, so two workers
 * acting on stale reads cannot both win.
 */
export interface ThreadStore {
  /** Reads a thread, or null when it has never been seen. */
  get(threadKey: string): Promise<Thread | null>;

  /** Creates the thread at cycle 0, phase `idle` if it is absent; returns the stored row either way. */
  ensure(threadKey: string, repo: string, pr: number): Promise<Thread>;

  /**
   * Starts the next round: sets `cycle` to `expectedCycle + 1` only if it is
   * still `expectedCycle`. @returns the new cycle, or null when another
   * worker advanced it first (the caller then re-reads and re-decides).
   */
  beginCycle(threadKey: string, expectedCycle: number): Promise<number | null>;

  /**
   * Sets the phase. With a `guard` the write applies only while the row still
   * matches. @returns false when the guard did not match or the thread is unknown.
   */
  setPhase(threadKey: string, phase: ThreadPhase, guard?: PhaseGuard): Promise<boolean>;

  /** Records the head commit the bot last acted on. */
  setHead(threadKey: string, headSha: string): Promise<void>;

  /** Lists threads, most recently updated first. */
  list(filter?: ThreadFilter): Promise<Thread[]>;
}

/**
 * Lifecycle of a supervised agent run. `lost` means the supervising host
 * vanished and nobody could re-attach; it is terminal and never implies a result.
 */
export type AgentRunState = "starting" | "running" | "exited" | "killed" | "lost";

/**
 * One agent run, recorded apart from the job that asked for it so a worker
 * restart does not lose track of the process and another supervisor can
 * re-attach or clean up.
 *
 * `host`, `pid`, `resultPath` and `transcriptPath` are diagnostic hints
 * local to one machine. Recovery never depends on them: when the host is
 * gone the run is `lost` and the step is re-run from database state. A pid or
 * a path may be reused by something else, so cleanup matches on the resource
 * ledger's `generation`, never on the pid or path alone.
 */
export interface AgentRunRecord {
  readonly id: string;
  readonly jobId: string;
  readonly threadKey: string;
  readonly role: string;
  readonly runner: string;
  readonly model: string | null;
  /** Process id on `host`, or null for an in-process runner or before the spawn. */
  readonly pid: number | null;
  /** The host the run lives on; only that host may signal the process. */
  readonly host: string;
  readonly state: AgentRunState;
  readonly startedAt: Date;
  readonly heartbeatAt: Date;
  /** Last output from the agent; distinguishes a busy agent from a hung one. */
  readonly lastActivityAt: Date | null;
  readonly finishedAt: Date | null;
  /** Where the run writes its final answer, so a re-attached supervisor can read it. */
  readonly resultPath: string | null;
  readonly transcriptPath: string | null;
  readonly exitCode: number | null;
  /** The runner's failure class as text, or null for a run that has not failed. */
  readonly failure: string | null;
}

/** Input for {@link AgentRunStore.start}. */
export type NewAgentRun = Pick<
  AgentRunRecord,
  "jobId" | "threadKey" | "role" | "runner" | "model" | "host" | "resultPath" | "transcriptPath"
>;

/** Fields a supervisor may update while a run is alive. */
export interface AgentRunProgress {
  readonly pid?: number;
  readonly state?: Extract<AgentRunState, "running">;
  readonly lastActivityAt?: Date;
}

/** How a run ended. */
export interface AgentRunEnd {
  readonly state: Extract<AgentRunState, "exited" | "killed" | "lost">;
  readonly exitCode: number | null;
  readonly failure: string | null;
}

/** Store for {@link AgentRunRecord} rows. The row is written before the process is created. */
export interface AgentRunStore {
  /** Records a run in state `starting`, before anything is spawned. */
  start(run: NewAgentRun): Promise<AgentRunRecord>;
  /** Heartbeats the run and applies progress. @returns false when the run is already finished. */
  touch(runId: string, progress?: AgentRunProgress): Promise<boolean>;
  /** Ends the run. Idempotent: the first terminal state wins. */
  finish(runId: string, end: AgentRunEnd): Promise<void>;
  get(runId: string): Promise<AgentRunRecord | null>;
  /** Runs not yet finished, optionally only those on one host. */
  listActive(host?: string): Promise<AgentRunRecord[]>;
}

/**
 * Events that can wake a parked thread. Kept deliberately small; a wait names
 * the events it cares about and ignores the rest.
 */
export type WaitTrigger =
  | "push"
  | "comment"
  | "review"
  | "checks"
  | "label"
  | "consent"
  | "base-moved"
  | "runner-resumed"
  | "budget-reset"
  | "manual"
  | "timer"
  /** A trusted human command (for example a retry) addressed to the bot. */
  | "command"
  /** A trusted human ruling on a disputed finding or a parked decision. */
  | "ruling";

/**
 * What happens when a wait reaches `expiresAt` without its event.
 * `resume` re-drives the thread; `notice` posts the one stop notice and leaves
 * the thread for a human. A wait never simply disappears.
 */
export type WaitExpiryAction = "resume" | "notice";

/** A parked thread: why it waits, at which head, and what resumes it. */
export interface WaitRecord {
  readonly threadKey: string;
  /** The head the wait was decided on. A wait at an old head is stale and is dropped on resume. */
  readonly head: string;
  /** Stable lowercase reason code; one wait per `(threadKey, head, reason)`. */
  readonly reason: string;
  readonly resumeOn: readonly WaitTrigger[];
  readonly createdAt: Date;
  /**
   * When the wait ends on its own. Every wait should carry one: a wait on an
   * event that never comes is otherwise a silently stuck thread. Null is
   * deprecated and kept only for records written by contract v1.
   */
  readonly expiresAt: Date | null;
  /** What expiry does. Absent means `resume` (the v1 behaviour). */
  readonly onExpiry?: WaitExpiryAction;
  /** The job to enqueue when the wait resumes or expires. */
  readonly followUp?: WaitFollowUp;
}

/**
 * The job a wait hands over to. Parking and naming the follow-up are one
 * write, and the store enqueues it in the SAME transaction that removes the
 * wait (on resume and on expiry), so a crash between "woke up" and "enqueued"
 * cannot strand the thread.
 */
export interface WaitFollowUp {
  readonly kind: JobKind;
  readonly payload: JsonObject;
  /** Defaults to `<threadKey>:<kind>`. */
  readonly dedupeKey?: string;
}

/** Options for {@link WaitStore.wait}. */
export interface WaitOptions {
  readonly onExpiry?: WaitExpiryAction;
  readonly followUp?: WaitFollowUp;
}

/**
 * Parks threads until an event. A wait is a row, not a sleeping process or a
 * timer in memory, so it survives restarts and works with run-once workers.
 */
export interface WaitStore {
  /** Parks the thread. Idempotent per `(threadKey, head, reason)`; a repeat refreshes `resumeOn`. */
  wait(
    threadKey: string,
    head: string,
    reason: string,
    resumeOn: readonly WaitTrigger[],
    expiresAt?: Date,
    options?: WaitOptions,
  ): Promise<void>;

  /**
   * Removes and returns the thread's waits that listen for `trigger`. Atomic:
   * each wait is returned to exactly one caller, and each wait's `followUp`
   * job is enqueued in the same transaction.
   */
  resume(threadKey: string, trigger: WaitTrigger): Promise<WaitRecord[]>;

  /** Current waits of a thread. */
  list(threadKey: string): Promise<WaitRecord[]>;

  /**
   * Removes and returns waits whose `expiresAt` has passed, in bounded
   * batches. A wait with `onExpiry: "resume"` (or none) has its `followUp`
   * enqueued in the same transaction; with `"notice"` the caller posts the notice.
   */
  takeExpired(now: Date, limit: number): Promise<WaitRecord[]>;

  /** Drops every wait of a thread (the pull request closed or consent was withdrawn). */
  clear(threadKey: string): Promise<number>;
}

/** One change to a runtime configuration key: who, when, old and new value. */
export interface RuntimeConfigAudit {
  readonly key: string;
  readonly actor: string;
  readonly at: Date;
  /** Null when the key did not exist before. */
  readonly oldValue: JsonValue | null;
  /** Null when the key was cleared. */
  readonly newValue: JsonValue | null;
}

/**
 * The small set of settings that change while the system runs (pauses,
 * breakers, concurrency, kill switch, dry run). Every change writes an audit
 * row in the same transaction; there is no unaudited write path.
 */
export interface RuntimeConfigStore {
  /** Reads a key, or null when unset. Always reads through to the store; callers do not cache across jobs. */
  get(key: string): Promise<JsonValue | null>;
  /** Reads every key. */
  getAll(): Promise<Readonly<Record<string, JsonValue>>>;
  /** Sets a key and records who did it. */
  set(key: string, value: JsonValue, actor: string): Promise<void>;
  /** Removes a key and records who did it. @returns false when it was not set. */
  clear(key: string, actor: string): Promise<boolean>;
  /** Audit rows, newest first, optionally for one key. */
  audit(key?: string, limit?: number): Promise<RuntimeConfigAudit[]>;
}

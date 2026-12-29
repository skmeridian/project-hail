import type { Queryable } from "../db.js";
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
   * hung produced nothing and is not a round.
   */
  readonly cycle: number;
  readonly phase: ThreadPhase;
  /** The last head commit the bot acted on, or null before the first read. */
  readonly headSha: string | null;
  /**
   * The forge's immutable id of the repository, where it has one. The slug in
   * `threadKey` changes when a repository is renamed or transferred; this id
   * does not, so the store can see that `new-name#7` is the thread it already
   * knows as `old-name#7` (see {@link ThreadStore.ensure}). Absent or null:
   * the forge has no such id or the adapter did not report one.
   */
  readonly repoId?: string | null;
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
  /** Only threads whose recorded head is this commit. */
  readonly headSha?: string;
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

  /**
   * Creates the thread at cycle 0, phase `idle` if it is absent; returns the stored row either way.
   *
   * With a `repoId`, identity is `(forge, repoId, pr)` before it is the key:
   * when a row with that identity exists under another key (the repository
   * was renamed or transferred), the store re-keys that row to `threadKey` in
   * one transaction, together with the thread's waits, holds, effects and
   * queued jobs, and returns it. A rename therefore never forks a thread into
   * two with separate verdicts and notices. Callers pass `RepoRef.id`
   * whenever the adapter reports one.
   */
  ensure(threadKey: string, repo: string, pr: number, repoId?: string): Promise<Thread>;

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

  /**
   * Records whether the pull request is closed, as just read from the code
   * host. The time it was first seen closed is kept until it is open again.
   * Closing also deletes the commits shadow mode kept for it.
   * Does nothing for an unknown thread.
   */
  setClosed(threadKey: string, closed: boolean): Promise<void>;

  /**
   * Records the head commit the bot last acted on. Compare-and-set: the write
   * applies only while the stored head is still `expectedPrevious` (null: no
   * head recorded yet), so two workers that read different heads cannot
   * overwrite each other and a late writer cannot move the record backwards.
   * @returns false when the stored head differed or the thread is unknown;
   * the caller then re-reads the forge and re-decides.
   */
  setHead(threadKey: string, headSha: string, expectedPrevious: string | null): Promise<boolean>;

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
  /** The effort this run was given. Null when nobody named one, including every row written before the column. */
  readonly effort: string | null;
  /** Process id on `host`, or null for an in-process runner or before the spawn. */
  readonly pid: number | null;
  /** The host the run lives on; only that host may signal the process. */
  readonly host: string;
  readonly state: AgentRunState;
  readonly startedAt: Date;
  readonly heartbeatAt: Date;
  /** Last output of the agent, or work of a process under it; distinguishes a busy agent from a hung one. */
  readonly lastActivityAt: Date | null;
  readonly finishedAt: Date | null;
  /** Where the run writes its final answer, so a re-attached supervisor can read it. */
  readonly resultPath: string | null;
  readonly transcriptPath: string | null;
  readonly exitCode: number | null;
  /** The runner's failure class as text, or null for a run that has not failed. */
  readonly failure: string | null;
  /** The tool call the agent has waited for longest, or null when none is open. The name only. */
  readonly tool: OpenToolCall | null;
  /** How long the run may be silent before the host ends it; null when it has no such limit. */
  readonly idleLimitMs: number | null;
  /** Why the run ended, as a code such as `silent` or `time-limit`; null while it runs or when nobody could say. */
  readonly ended: string | null;
}

/** A tool call whose result has not come yet. */
export interface OpenToolCall {
  readonly name: string;
  readonly since: Date;
}

/** Input for {@link AgentRunStore.start}. */
export type NewAgentRun = Pick<
  AgentRunRecord,
  | "jobId"
  | "threadKey"
  | "role"
  | "runner"
  | "model"
  | "effort"
  | "host"
  | "resultPath"
  | "transcriptPath"
>;

/**
 * A place in an account: one vendor sign-in that several runs share.
 * `account` names it and never holds a path or a credential.
 */
export interface AccountPlace {
  readonly account: string;
  /** How many of its runs may be unfinished at once. null: any number. */
  readonly maxRuns: number | null;
  /**
   * True: the runs of every host count, because the operator gave the sign-in
   * a name. False: only those of the run's own host, because nobody said that
   * another host uses the same sign-in.
   */
  readonly everyHost: boolean;
  /**
   * How long a run may go without a sign of its worker and still count
   * (`jobs.lease`). After that its worker is gone and the place is free.
   */
  readonly leaseMs: number;
}

/** Fields a supervisor may update while a run is alive. */
export interface AgentRunProgress {
  readonly pid?: number;
  readonly state?: Extract<AgentRunState, "running">;
  readonly lastActivityAt?: Date;
  /** Null: no tool call is open. Omitted: unchanged. */
  readonly tool?: OpenToolCall | null;
  readonly idleLimitMs?: number;
}

/** How a run ended. */
export interface AgentRunEnd {
  readonly state: Extract<AgentRunState, "exited" | "killed" | "lost">;
  readonly exitCode: number | null;
  readonly failure: string | null;
  /** See {@link AgentRunRecord.ended}. */
  readonly ended?: string;
}

/** Store for {@link AgentRunRecord} rows. The row is written before the process is created. */
export interface AgentRunStore {
  /** Records a run in state `starting`, before anything is spawned. */
  start(run: NewAgentRun): Promise<AgentRunRecord>;
  /**
   * Like `start`, for a run that needs a place in an account. Counting and
   * recording are one step, so two workers never take the last place both.
   * @returns null, with nothing recorded, when every place is taken.
   */
  startWithin(run: NewAgentRun, place: AccountPlace): Promise<AgentRunRecord | null>;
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
  /**
   * Parks the thread. Idempotent per `(threadKey, head, reason)`; a repeat refreshes `resumeOn` and may bring the expiry forward, never push it out.
   * Rejects a wait that resumes on expiry (the default) and names no `followUp`: it would end in nothing.
   */
  wait(
    threadKey: string,
    head: string,
    reason: string,
    resumeOn: readonly WaitTrigger[],
    expiresAt?: Date,
    options?: WaitOptions,
  ): Promise<void>;

  /**
   * Removes the thread's waits that listen for `trigger` and returns those
   * that were decided on `head`, the thread's current head as the caller just
   * read it. A matching wait at any other head is stale: it is removed in the
   * same statement, its `followUp` is NOT enqueued and it is not returned, so
   * a decision parked at an old commit can never resume against a new one.
   *
   * Atomic: each wait is returned to exactly one caller, and each returned
   * wait's `followUp` job is enqueued in the same transaction.
   */
  resume(threadKey: string, trigger: WaitTrigger, head: string): Promise<WaitRecord[]>;

  /** Current waits of a thread. */
  list(threadKey: string): Promise<WaitRecord[]>;

  /**
   * Removes and returns waits whose `expiresAt` has passed, in bounded
   * batches. In the same transaction a wait with `onExpiry: "resume"` (or none)
   * has its `followUp` enqueued, and one with `"notice"` has its `run.notice`
   * job enqueued instead; the caller posts nothing itself.
   *
   * Atomic: selecting and removing are one statement (or one transaction that
   * locks the rows and skips rows another caller has locked), so concurrent
   * ticks on several hosts each get disjoint batches and no expired wait is
   * returned twice or enqueued twice. "Expired" is judged by the store's own
   * clock when it has one; `now` is the caller's view for the in-memory fake.
   */
  takeExpired(now: Date, limit: number): Promise<WaitRecord[]>;

  /** Drops every wait of a thread (the pull request closed or consent was withdrawn). */
  clear(threadKey: string): Promise<number>;
}

/** Who placed or lifted a hold: the forge's stable account id, with the login kept for display only. */
export interface HoldActor {
  /** Stable account id as the forge issues it. Trust is decided on this, never on the login. */
  readonly id: string;
  /** Login at the time of the action. Display only: logins can be renamed and reused. */
  readonly login: string;
}

/** A merge hold on one thread. */
export interface HoldRecord {
  readonly threadKey: string;
  /** Stable id of the hold within the thread, so two holds can be told apart and lifted separately. */
  readonly id: string;
  /** Host-bounded reason text. Untrusted when shown: it came from a human's marker or command. */
  readonly reason: string;
  readonly placedBy: HoldActor;
  readonly placedAt: Date;
  /** When the comment that asked for the hold was written, in the code host's time; null when not known. */
  readonly saidAt: Date | null;
  /** Null while the hold is in force. */
  readonly liftedBy: HoldActor | null;
  readonly liftedAt: Date | null;
}

/**
 * Durable merge holds.
 *
 * A hold marker in a pull request body is how a trusted actor ASKS for a
 * hold; this table is where the hold LIVES. The host records a hold when it
 * sees the marker in a body whose last editor is trusted, and from then on
 * the hold does not depend on the body: editing the marker out, by anyone,
 * does not lift it. That closes the hole where an untrusted editor (or an
 * agent) removes a hold by rewriting the description.
 *
 * Invariants:
 * - Only a trusted actor places a hold and only a trusted actor lifts one.
 *   The CALLER establishes trust (role read now, stable account id) before
 *   calling; the store records who it was.
 * - Fail closed: when holds cannot be read, the gate treats the thread as held.
 * - Rows are never deleted while the thread is open; a lifted hold stays as
 *   an audit record.
 */
export interface HoldStore {
  /**
   * Records a hold. Idempotent per `(threadKey, id)`: a repeat returns the
   * stored record unchanged and never re-opens a hold that was lifted.
   * `saidAt` is when it was asked for, in the code host's time, not ours.
   */
  place(
    threadKey: string,
    id: string,
    reason: string,
    by: HoldActor,
    saidAt?: Date | null,
  ): Promise<HoldRecord>;
  /**
   * Lifts a hold. @returns false when there is no such hold in force.
   * Idempotent: lifting twice keeps the first lifter.
   */
  lift(threadKey: string, id: string, by: HoldActor): Promise<boolean>;
  /** The holds in force on a thread. Throws when unreadable; it never returns an empty list in place of an answer. */
  active(threadKey: string): Promise<HoldRecord[]>;
  /** Every hold of a thread, lifted ones included, oldest first. */
  history(threadKey: string): Promise<HoldRecord[]>;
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

/**
 * Identity of one version of one object an event reports: a comment or a
 * review as it stood after one particular edit.
 *
 * The same object version reaches ingest more than once with different
 * delivery ids: by webhook and by polling, or by a redelivery. Delivery ids
 * therefore cannot say "this was already taken in"; this key can.
 */
export interface ProcessedEventKey {
  /** The forge instance (configuration id). */
  readonly forgeId: string;
  /** The repository on that forge, as its slug. */
  readonly repo: string;
  /** The object, with its type: `comment:<id>` or `review:<id>`. */
  readonly objectId: string;
  /**
   * The object's version: its last-modified time as the forge states it,
   * normalised. An edit is a new version and is taken in again.
   */
  readonly editVersion: string;
}

/**
 * Durable record of the object versions ingest has already turned into jobs,
 * shared by webhook ingest and polling ingest. Rows live in Postgres; an
 * in-memory fake exists for tests.
 *
 * Invariant: a key is recorded in the SAME transaction that enqueues its
 * job ({@link ProcessedEventStore.within}), and an event is dropped as a
 * duplicate only when its key is recorded. So a key is committed exactly
 * when its job is: simultaneous arrivals of one object version enqueue one
 * job, and a failure enqueues nothing and records nothing, so the event is
 * taken in when it comes back. Rows are pruned by age by the janitor; keep
 * them at least as long as a forge may redeliver or a poll may look back.
 */
export interface ProcessedEventStore {
  /** True when this object version is recorded. Throws when the store cannot answer; it never answers "no" in place of an error. */
  has(key: ProcessedEventKey): Promise<boolean>;
  /**
   * Records the object version. Idempotent across hosts. `threadKey` names the
   * pull request it is about, which the record outlives; null when that is not known.
   * @returns true when this call created the record, false when it already existed.
   */
  record(
    key: ProcessedEventKey,
    deliveryId: string,
    at: Date,
    threadKey: string | null,
  ): Promise<boolean>;
  /**
   * The same store writing through `tx`, so that what it records commits or
   * rolls back with that transaction. Used inside {@link JobStore.ingest}.
   */
  within(tx: Queryable): ProcessedEventStore;
}

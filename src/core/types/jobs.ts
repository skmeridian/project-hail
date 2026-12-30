import type { JsonObject, JsonValue } from "./json.js";

/**
 * Every job kind the queue accepts. The names are a stable contract (they are
 * stored in rows and appear in dedupe keys and log events): add, never rename,
 * and move a removed one to {@link RETIRED_JOB_KINDS}.
 */
export const JOB_KINDS = [
  "comment",
  "review",
  "pr.opened",
  "pr.synchronize",
  "pr.closed",
  "pr.reopened",
  "pr.edited",
  "pr.labeled",
  "pr.unlabeled",
  "push",
  "check_suite",
  "workflow_run",
  "run.fixer",
  "run.internal-review",
  "run.external-review",
  "run.measure",
  "run.scan",
  "run.merge",
  "run.review-check",
  "run.resolve-conflict",
  "run.update-branch",
  "reconcile.repo",
  "run.notice",
  "run.external-agent",
  "run.build-look",
] as const;

/** One of {@link JOB_KINDS}. */
export type JobKind = (typeof JOB_KINDS)[number];

/**
 * Kinds that existed once and whose work nothing needs any more. The queue
 * ends a waiting job of one of these; no claim would ever take it.
 *
 * A kind that is on neither list belongs to a newer version of Hail: this one
 * leaves it alone, for the newer worker beside it or the next upgrade. So a
 * removed kind must come here, and a name on this list is never used again.
 */
export const RETIRED_JOB_KINDS: readonly string[] = ["run.cleanup-workspace"];

/** Narrows an arbitrary string (a row value, a CLI argument) to a known job kind. */
export function isJobKind(value: string): value is JobKind {
  return (JOB_KINDS as readonly string[]).includes(value);
}

/**
 * Queue states. `queued` waits for a claim, `claimed` is leased to one worker,
 * `done` and `failed` are terminal. There is no other state: a retry is a
 * `queued` row with a later `availableAt`.
 */
export type JobState = "queued" | "claimed" | "done" | "failed";

/**
 * What a job needs from the machine that runs it. `workspace` means a local
 * checkout and `git`; `agent` means an agent runner can be started there.
 * A job with no needs is a "short" job: it uses only Postgres and the code
 * host API, needs no file system, and must fit a serverless time limit.
 */
export type JobNeed = "workspace" | "agent";

/**
 * Needs per job kind. A worker claims only kinds whose needs it can satisfy
 * (see {@link canRun}), which is what lets short jobs run in a serverless
 * function while agent jobs run where a workspace and a runner exist.
 */
export const JOB_NEEDS: Readonly<Record<JobKind, readonly JobNeed[]>> = {
  comment: [],
  review: [],
  "pr.opened": [],
  "pr.synchronize": [],
  "pr.closed": [],
  "pr.reopened": [],
  "pr.edited": [],
  "pr.labeled": [],
  "pr.unlabeled": [],
  push: [],
  check_suite: [],
  workflow_run: [],
  "run.fixer": ["workspace", "agent"],
  "run.internal-review": ["workspace", "agent"],
  "run.external-review": [],
  // Reads the size of a change from a checkout; starts no agent.
  "run.measure": ["workspace"],
  // Security scans of a checkout; starts no agent.
  "run.scan": ["workspace"],
  "run.merge": [],
  // Corrects Hail's own check on the code host; reads and writes nothing else.
  "run.review-check": [],
  "run.resolve-conflict": ["workspace", "agent"],
  // Starts no agent. Its checkout is composed with the agent step, so only a worker with both has one.
  "run.update-branch": ["workspace", "agent"],
  "reconcile.repo": [],
  // Posting the one notice of a stop needs only the store and the code host.
  "run.notice": [],
  // A review by a local agent on behalf of an external reviewer.
  "run.external-agent": ["workspace", "agent"],
  // One look at one issue. It may plan or build in the same job.
  "run.build-look": ["workspace", "agent"],
};

/** Background work nobody waits for. None of it starts an agent. */
const SYNC_KINDS: ReadonlySet<JobKind> = new Set(["run.update-branch", "reconcile.repo"]);

/**
 * Kinds that start an agent and may therefore run for a long time. The worker
 * caps these separately so a full long lane never starves short jobs.
 * Derived from {@link JOB_NEEDS}, without the {@link SYNC_KINDS}.
 */
export const LONG_KINDS: ReadonlySet<JobKind> = new Set(
  JOB_KINDS.filter((kind) => JOB_NEEDS[kind].includes("agent") && !SYNC_KINDS.has(kind)),
);

/**
 * Kinds that load the machine they run on for minutes: every agent run, and
 * the work on a checkout that a pull request waits for. `run.scan` clones the
 * repository afresh and runs the configured audit programs over two trees.
 * `run.measure` fetches the repository, and clones it where no object cache
 * is kept.
 */
export const HEAVY_KINDS: ReadonlySet<JobKind> = new Set([
  ...LONG_KINDS,
  "run.measure",
  "run.scan",
]);

/**
 * Which kinds compete with each other for a claim. Repositories take turns
 * per lane, so one repository's flood of webhook events does not use up the
 * turn of its own agent work, and the other way round.
 *
 * - `heavy`: what loads the machine for minutes ({@link HEAVY_KINDS}).
 * - `sync`: background work nobody waits for: bringing a branch up to date
 *   with its base, re-deriving a repository's state.
 * - `short`: everything else.
 */
export type ClaimLane = "heavy" | "sync" | "short";

/** The {@link ClaimLane} of a kind. */
export function claimLane(kind: JobKind): ClaimLane {
  if (HEAVY_KINDS.has(kind)) return "heavy";
  return SYNC_KINDS.has(kind) ? "sync" : "short";
}

/** True when a worker offering `capabilities` can run `kind`: every need is offered. */
export function canRun(kind: JobKind, capabilities: ReadonlySet<JobNeed>): boolean {
  return JOB_NEEDS[kind].every((need) => capabilities.has(need));
}

/**
 * The kinds a worker with `capabilities` may claim, in {@link JOB_KINDS}
 * order. Pass the result as `includeKinds` to `JobStore.claim` so a worker
 * never claims a job it cannot run.
 */
export function kindsRunnableWith(capabilities: ReadonlySet<JobNeed>): JobKind[] {
  return JOB_KINDS.filter((kind) => canRun(kind, capabilities));
}

/**
 * How a finished job ended. This is data, stored in the `outcome` column; it
 * is never encoded in or parsed back out of the human-readable `error` text.
 *
 * - `done`: the handler did its work.
 * - `failed`: the handler could not do its work and will not be retried.
 * - `superseded`: newer work replaced this job; nothing is wrong and no notice is posted.
 * - `ignored`: a rule decided there was nothing to do (consent absent, duplicate event).
 */
export type OutcomeKind = "done" | "failed" | "superseded" | "ignored";

/** A machine-readable reason a job stopped short, mirrored from a gate blocker. */
export interface OutcomeBlocker {
  /** Stable identifier of the rule that blocked, such as `consent` or `checks-green`. */
  readonly id: string;
  /** Optional human-readable detail. Never contains secrets or raw untrusted text. */
  readonly detail?: string;
}

/**
 * The typed result every handler returns and the store persists.
 * `summary` is one line for logs and `hail jobs`; `reason` is a stable
 * lowercase code (`no-consent`, `head-moved`, `budget-exhausted`).
 */
export interface Outcome {
  readonly kind: OutcomeKind;
  readonly summary: string;
  readonly reason?: string;
  readonly blockers?: readonly OutcomeBlocker[];
  /** Set when the job failed only because it waited too long: the code of what it waited for. */
  readonly waitedFor?: string;
}

/**
 * A job row. `id` is the database identifier rendered as a string (a 64-bit
 * integer does not fit a JavaScript number).
 */
export interface Job {
  readonly id: string;
  readonly kind: JobKind;
  /** `<threadKey>:<kind>[:<discriminator>]`. Unique among `queued` rows. */
  readonly dedupeKey: string;
  /**
   * The concurrency key: at most one job per `threadKey` is `claimed` at any
   * time. It is a stored column, written at insert. Code must never derive it
   * by splitting `dedupeKey`.
   */
  readonly threadKey: string;
  readonly payload: JsonObject;
  readonly state: JobState;
  /** Number of claims so far. Together with `claimedBy` it fences the lease. */
  readonly attempts: number;
  readonly availableAt: Date;
  readonly claimedBy: string | null;
  readonly claimedAt: Date | null;
  /** Last time the worker holding the lease proved it was alive. */
  readonly heartbeatAt: Date | null;
  /** Last time the work itself made progress (agent output); lets a hung handler be reaped. */
  readonly lastActivityAt: Date | null;
  readonly finishedAt: Date | null;
  /** Human-readable failure text. Never parsed; see `outcome` for the typed result. */
  readonly error: string | null;
  readonly outcome: Outcome | null;
  /** The delivery that produced this job, when it came from a webhook or a poll. */
  readonly deliveryId: string | null;
  readonly createdAt: Date;
  /**
   * When the last wait that is not counted ended (`RequeueOptions.uncounted`).
   * The job's age is measured from then. Absent: from `createdAt`.
   */
  readonly ageFrom?: Date;
}

/** Input for inserting a job. The store assigns the id, the state and the timestamps. */
export interface NewJob {
  readonly kind: JobKind;
  readonly dedupeKey: string;
  /** See {@link Job.threadKey}. For repository-level jobs this is the repository key. */
  readonly threadKey: string;
  readonly payload: JsonObject;
  /** Earliest claim time. Omitted means now. */
  readonly availableAt?: Date;
  readonly deliveryId?: string;
}

/**
 * One received webhook delivery (or one synthesised poll event).
 * `deliveryId` is the code host's delivery identifier and is unique across
 * the installation: an adapter for a non-default forge prefixes it with its
 * forge id so two forges can never collide.
 */
export interface Delivery {
  readonly deliveryId: string;
  /** The code host's native event name, kept for diagnosis. */
  readonly event: string;
  readonly action: string | null;
  /** Repository slug, or null for an event that names no repository. */
  readonly repo: string | null;
  /** The small normalised payload, not the raw body. */
  readonly payload: JsonObject;
  readonly receivedAt: Date;
  /**
   * The forge instance the delivery came from. Delivery identity is
   * `(forgeId, deliveryId)`: the store keeps it in its own column and the
   * uniqueness rule covers both, so two forges can never collide even
   * without the id prefix. Absent means the default forge (contract v1).
   */
  readonly forgeId?: string;
}

/** Input for recording a delivery; the store stamps `receivedAt`. */
export type NewDelivery = Omit<Delivery, "receivedAt">;

/**
 * Combines the payload of a queued job with a newer payload for the same
 * dedupe key. Pure. It must never drop a field the incoming payload lacks:
 * the queued row may carry facts (a requested mode, a recorded head) that the
 * newer event does not repeat. Dropping a field is always a stated decision:
 * an explicit `null` in the incoming payload, or a head-bound field when the
 * head changed (see {@link mergePayloadDroppingHeadBound}).
 */
export type PayloadMerge = (queued: JsonObject, incoming: JsonObject) => JsonObject;

/** Per-kind merge functions. A kind without one uses {@link mergePayloadKeepingMissing}. */
export type PayloadMergers = Readonly<Partial<Record<JobKind, PayloadMerge>>>;

/**
 * The default {@link PayloadMerge}: fields of `incoming` win, every field
 * only `queued` has is kept, and a field `incoming` sets to `null` is
 * removed. The explicit `null` is the only way to clear a queued field, so a
 * newer event can withdraw a fact (a requested mode, a recorded verdict id)
 * without a payload that merely omits the field ever doing so by accident.
 */
export function mergePayloadKeepingMissing(queued: JsonObject, incoming: JsonObject): JsonObject {
  const merged: Record<string, JsonValue> = { ...queued };
  for (const [key, value] of Object.entries(incoming)) {
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

/**
 * Builds a {@link PayloadMerge} for a kind whose payload carries facts that
 * are true only for one head commit (a verdict id, a carry proof, a list of
 * findings). When both payloads name a head under `headKey` and the heads
 * differ, the `headBound` fields of the queued payload are dropped before
 * the default merge, so a fact about the old commit can never ride along
 * with the new one. With the same head, or a payload that names none, it is
 * exactly {@link mergePayloadKeepingMissing}.
 */
export function mergePayloadDroppingHeadBound(
  headBound: readonly string[],
  headKey = "headSha",
): PayloadMerge {
  return (queued, incoming) => {
    const before = queued[headKey];
    const after = incoming[headKey];
    const moved = typeof before === "string" && typeof after === "string" && before !== after;
    if (!moved) return mergePayloadKeepingMissing(queued, incoming);
    const kept: Record<string, JsonValue> = {};
    for (const [key, value] of Object.entries(queued)) {
      if (!headBound.includes(key)) kept[key] = value;
    }
    return mergePayloadKeepingMissing(kept, incoming);
  };
}

/** Result of inserting one job. `created: false` means it merged into an existing queued row. */
export interface EnqueueResult {
  readonly jobId: string;
  readonly created: boolean;
}

/**
 * Result of {@link JobStore.ingest}. `duplicate: true` means the delivery id
 * was already recorded and nothing was enqueued; the caller answers the
 * sender with success either way.
 */
export interface IngestResult {
  readonly duplicate: boolean;
  readonly deliveryId: string;
  readonly jobs: readonly EnqueueResult[];
}

/**
 * A fenced lease on a claimed job. Every write a worker makes on behalf of a
 * job presents its lease; the store applies the write only while `workerId`
 * and `attempt` still match the row. A job that was reaped and claimed again
 * therefore can never be finished, failed or re-queued by its old holder.
 */
export interface Lease {
  readonly jobId: string;
  readonly workerId: string;
  /** The value of `attempts` this claim produced. */
  readonly attempt: number;
  /**
   * A unique, unguessable value generated by the store for this claim and
   * compared on every lease-taking write. `attempt` alone is not a fence:
   * {@link JobStore.requeueWithoutAttempt} refunds the attempt, so the next
   * claim by the same worker would repeat `(workerId, attempt)`. Optional in
   * the type only for contract v1 stores; a store that issues tokens rejects
   * a lease without one.
   */
  readonly token?: string;
}

/** A claimed job together with the lease that proves the claim. */
export interface ClaimedJob {
  readonly job: Job;
  readonly lease: Lease;
}

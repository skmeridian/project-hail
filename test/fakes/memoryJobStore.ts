import type { OutboxJobStore } from "../../src/core/followUps.js";
import type {
  ClaimedJob,
  ClaimOptions,
  EnqueueResult,
  FailOptions,
  IngestResult,
  Job,
  JobFilter,
  JobKind,
  JobState,
  JobStore,
  Lease,
  NewDelivery,
  NewJob,
  Outcome,
  QueueStats,
  ReapResult,
  RequeueOptions,
} from "../../src/core/types.js";

type Row = { -readonly [K in keyof Job]: Job[K] };

/**
 * A minimal in-memory `JobStore` for the worker tests. It models the four
 * store invariants the worker relies on (delivery idempotency, one queued row
 * per dedupe key, one claimed row per thread, fenced leases) and nothing more:
 * it is single-process and makes no claim about locking. The Postgres store
 * and its shared behavioural suite are the authority; when a fuller fake
 * arrives with them it replaces this one.
 */
export class MemoryJobStore implements JobStore, OutboxJobStore {
  private readonly rows: Row[] = [];
  private readonly deliveries = new Set<string>();
  private nextId = 1;

  constructor(private readonly clock: { now(): Date }) {}

  ingest(delivery: NewDelivery, jobs: readonly NewJob[]): Promise<IngestResult> {
    if (this.deliveries.has(delivery.deliveryId)) {
      return Promise.resolve({ duplicate: true, deliveryId: delivery.deliveryId, jobs: [] });
    }
    this.deliveries.add(delivery.deliveryId);
    const results = jobs.map((job) =>
      this.insert({ ...job, deliveryId: job.deliveryId ?? delivery.deliveryId }),
    );
    return Promise.resolve({ duplicate: false, deliveryId: delivery.deliveryId, jobs: results });
  }

  enqueue(job: NewJob): Promise<EnqueueResult> {
    return Promise.resolve(this.insert(job));
  }

  enqueueAt(job: NewJob, availableAt: Date): Promise<EnqueueResult> {
    return Promise.resolve(this.insert({ ...job, availableAt }));
  }

  claim(options: ClaimOptions): Promise<ClaimedJob | null> {
    const now = this.clock.now();
    const busy = new Set(
      this.rows.filter((row) => row.state === "claimed").map((row) => row.threadKey),
    );
    const priority = new Set(options.priorityThreads ?? []);
    const candidates = this.rows.filter(
      (row) =>
        row.state === "queued" &&
        row.availableAt.getTime() <= now.getTime() &&
        !busy.has(row.threadKey) &&
        (options.includeKinds === undefined || options.includeKinds.includes(row.kind)) &&
        !(options.excludeKinds ?? []).includes(row.kind),
    );
    // Insertion order is first in, first out; a stable sort keeps it within each group.
    candidates.sort(
      (a, b) => Number(priority.has(b.threadKey)) - Number(priority.has(a.threadKey)),
    );
    const row = candidates[0];
    if (row === undefined) return Promise.resolve(null);
    row.state = "claimed";
    row.attempts += 1;
    row.claimedBy = options.workerId;
    row.claimedAt = now;
    row.heartbeatAt = now;
    return Promise.resolve({
      job: { ...row },
      lease: { jobId: row.id, workerId: options.workerId, attempt: row.attempts },
    });
  }

  heartbeat(lease: Lease, activityAt?: Date): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    row.heartbeatAt = this.clock.now();
    if (activityAt !== undefined) row.lastActivityAt = activityAt;
    return Promise.resolve(true);
  }

  finish(lease: Lease, outcome: Outcome): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    this.end(row, outcome.kind === "failed" ? "failed" : "done", outcome, null);
    return Promise.resolve(true);
  }

  /** Ends the job and enqueues its follow-ups as one step; nothing is enqueued when the lease is lost. */
  finishWithFollowUps(
    lease: Lease,
    outcome: Outcome,
    followUps: readonly NewJob[],
  ): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    this.end(row, outcome.kind === "failed" ? "failed" : "done", outcome, null);
    for (const followUp of followUps) this.insert(followUp);
    return Promise.resolve(true);
  }

  fail(lease: Lease, options: FailOptions): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    if (options.retry) {
      const delayMs = (options.delaySeconds ?? 0) * 1000;
      this.requeue(row, new Date(this.clock.now().getTime() + delayMs));
      row.error = options.error;
    } else {
      const outcome = options.outcome ?? { kind: "failed", summary: options.error };
      this.end(row, "failed", outcome, options.error);
    }
    return Promise.resolve(true);
  }

  requeueWithoutAttempt(lease: Lease, options: RequeueOptions): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    this.requeue(row, options.availableAt);
    row.attempts -= 1;
    return Promise.resolve(true);
  }

  supersede(jobId: string, reason: string): Promise<boolean> {
    const row = this.rows.find((entry) => entry.id === jobId);
    if (row?.state !== "claimed") return Promise.resolve(false);
    this.end(row, "done", { kind: "superseded", summary: reason, reason: "superseded" }, null);
    return Promise.resolve(true);
  }

  supersedeQueued(threadKey: string, reason: string, kinds?: readonly JobKind[]): Promise<number> {
    let ended = 0;
    for (const row of this.rows) {
      if (row.state !== "queued" || row.threadKey !== threadKey) continue;
      if (kinds !== undefined && !kinds.includes(row.kind)) continue;
      this.end(row, "done", { kind: "superseded", summary: reason, reason: "superseded" }, null);
      ended += 1;
    }
    return Promise.resolve(ended);
  }

  reap(staleSeconds: number): Promise<ReapResult> {
    const cutoff = this.clock.now().getTime() - staleSeconds * 1000;
    return Promise.resolve(
      this.recover((row) => (row.heartbeatAt ?? row.claimedAt ?? new Date(0)).getTime() < cutoff),
    );
  }

  reapDeadHolders(workerIdPrefix: string, liveWorkerIds: readonly string[]): Promise<ReapResult> {
    return Promise.resolve(
      this.recover((row) => {
        const holder = row.claimedBy ?? "";
        return holder.startsWith(workerIdPrefix) && !liveWorkerIds.includes(holder);
      }),
    );
  }

  stats(): Promise<QueueStats> {
    const byState: Record<JobState, number> = { queued: 0, claimed: 0, done: 0, failed: 0 };
    const queuedByKind: Partial<Record<JobKind, number>> = {};
    let oldest: Date | null = null;
    for (const row of this.rows) {
      byState[row.state] += 1;
      if (row.state !== "queued") continue;
      queuedByKind[row.kind] = (queuedByKind[row.kind] ?? 0) + 1;
      if (oldest === null || row.createdAt < oldest) oldest = row.createdAt;
    }
    return Promise.resolve({ byState, queuedByKind, oldestQueuedAt: oldest });
  }

  list(filter: JobFilter = {}): Promise<Job[]> {
    const matches = this.rows.filter(
      (row) =>
        (filter.states === undefined || filter.states.includes(row.state)) &&
        (filter.kinds === undefined || filter.kinds.includes(row.kind)) &&
        (filter.threadKey === undefined || filter.threadKey === row.threadKey),
    );
    const newestFirst = matches.reverse().map((row) => ({ ...row }));
    return Promise.resolve(
      filter.limit === undefined ? newestFirst : newestFirst.slice(0, filter.limit),
    );
  }

  get(jobId: string): Promise<Job | null> {
    const row = this.rows.find((entry) => entry.id === jobId);
    return Promise.resolve(row === undefined ? null : { ...row });
  }

  private insert(job: NewJob): EnqueueResult {
    const now = this.clock.now();
    const queued = this.rows.find(
      (row) => row.state === "queued" && row.dedupeKey === job.dedupeKey,
    );
    if (queued !== undefined) {
      queued.payload = job.payload;
      if (job.availableAt !== undefined) queued.availableAt = job.availableAt;
      return { jobId: queued.id, created: false };
    }
    const id = String(this.nextId);
    this.nextId += 1;
    this.rows.push({
      id,
      kind: job.kind,
      dedupeKey: job.dedupeKey,
      threadKey: job.threadKey,
      payload: job.payload,
      state: "queued",
      attempts: 0,
      availableAt: job.availableAt ?? now,
      claimedBy: null,
      claimedAt: null,
      heartbeatAt: null,
      lastActivityAt: null,
      finishedAt: null,
      error: null,
      outcome: null,
      deliveryId: job.deliveryId ?? null,
      createdAt: now,
    });
    return { jobId: id, created: true };
  }

  /** The row a lease still owns, or undefined when the lease is lost. */
  private held(lease: Lease): Row | undefined {
    return this.rows.find(
      (row) =>
        row.id === lease.jobId &&
        row.state === "claimed" &&
        row.claimedBy === lease.workerId &&
        row.attempts === lease.attempt,
    );
  }

  private requeue(row: Row, availableAt: Date): void {
    row.state = "queued";
    row.availableAt = availableAt;
    row.claimedBy = null;
    row.claimedAt = null;
    row.heartbeatAt = null;
  }

  private end(row: Row, state: "done" | "failed", outcome: Outcome, error: string | null): void {
    row.state = state;
    row.outcome = outcome;
    row.error = error;
    row.finishedAt = this.clock.now();
    row.claimedBy = null;
  }

  private recover(isAbandoned: (row: Row) => boolean): ReapResult {
    const requeued: string[] = [];
    const superseded: string[] = [];
    for (const row of this.rows) {
      if (row.state !== "claimed" || !isAbandoned(row)) continue;
      const twin = this.rows.some(
        (other) => other.state === "queued" && other.dedupeKey === row.dedupeKey,
      );
      if (twin) {
        const outcome: Outcome = {
          kind: "superseded",
          summary: "a queued twin holds the dedupe key",
          reason: "superseded",
        };
        this.end(row, "done", outcome, null);
        superseded.push(row.id);
      } else {
        this.requeue(row, this.clock.now());
        requeued.push(row.id);
      }
    }
    return { requeued, superseded };
  }
}

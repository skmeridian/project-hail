import {
  clipError,
  requeueLimitOutcome,
  supersededOutcome,
  terminalState,
  twinOutcome,
} from "../../src/core/jobRow.js";
import { DEFAULT_MAX_REQUEUES, mergePayloadShallow } from "../../src/core/storeTypes.js";
import type {
  JobStoreExt,
  JobStoreOptions,
  PayloadMergeByKind,
  RequeueResult,
} from "../../src/core/storeTypes.js";
import { JOB_KINDS } from "../../src/core/types.js";
import type {
  ClaimOptions,
  ClaimedJob,
  Clock,
  Delivery,
  EnqueueResult,
  FailOptions,
  IngestResult,
  Job,
  JobFilter,
  JobKind,
  JobState,
  Lease,
  NewDelivery,
  NewJob,
  Outcome,
  QueueStats,
  ReapResult,
  RequeueOptions,
} from "../../src/core/types.js";

/** A job as the fake holds it: the public row plus the counters the store keeps to itself. */
interface Row {
  job: Job;
  leaseSeq: number;
  requeues: number;
}

/**
 * The job queue in memory, with the same rules as the Postgres store: one
 * queued row per dedupe key, one claimed row per thread, fenced leases with a
 * claim counter that only grows, twin-aware re-queues, bounded "not now".
 * It runs the same behavioural suite as the Postgres store. Time comes from
 * the injected clock.
 */
export class FakeJobStore implements JobStoreExt {
  /** Recorded deliveries, in arrival order, for assertions. */
  readonly deliveries: Delivery[] = [];
  private readonly rows: Row[] = [];
  private nextId = 1;
  private readonly merges: PayloadMergeByKind;
  private readonly maxRequeues: number;

  constructor(
    private readonly clock: Clock,
    options: JobStoreOptions = {},
  ) {
    this.merges = options.payloadMerge ?? {};
    this.maxRequeues = Math.max(0, Math.floor(options.maxRequeues ?? DEFAULT_MAX_REQUEUES));
  }

  ingest(delivery: NewDelivery, jobs: readonly NewJob[]): Promise<IngestResult> {
    if (this.deliveries.some((seen) => seen.deliveryId === delivery.deliveryId)) {
      return Promise.resolve({ duplicate: true, deliveryId: delivery.deliveryId, jobs: [] });
    }
    this.deliveries.push({ ...delivery, receivedAt: this.clock.now() });
    const enqueued = jobs.map((job) =>
      this.upsert(
        job.deliveryId === undefined ? { ...job, deliveryId: delivery.deliveryId } : job,
        undefined,
      ),
    );
    return Promise.resolve({ duplicate: false, deliveryId: delivery.deliveryId, jobs: enqueued });
  }

  enqueue(job: NewJob): Promise<EnqueueResult> {
    return Promise.resolve(this.upsert(job, undefined));
  }

  enqueueAt(job: NewJob, availableAt: Date): Promise<EnqueueResult> {
    return Promise.resolve(this.upsert(job, availableAt));
  }

  claim(options: ClaimOptions): Promise<ClaimedJob | null> {
    const now = this.clock.now().getTime();
    const include = options.includeKinds ?? JOB_KINDS;
    const exclude = options.excludeKinds ?? [];
    const priority = options.priorityThreads ?? [];
    const busy = new Set(
      this.rows.filter((row) => row.job.state === "claimed").map((row) => row.job.threadKey),
    );
    const runnable = this.rows.filter(
      ({ job }) =>
        job.state === "queued" &&
        job.availableAt.getTime() <= now &&
        include.includes(job.kind) &&
        !exclude.includes(job.kind) &&
        !busy.has(job.threadKey),
    );
    // Rows are kept in insertion order, so a stable pick of the first
    // priority row, else the first row, is "priority threads, then FIFO".
    const row = runnable.find(({ job }) => priority.includes(job.threadKey)) ?? runnable[0];
    if (row === undefined) return Promise.resolve(null);
    const at = this.clock.now();
    row.leaseSeq += 1;
    row.job = {
      ...row.job,
      state: "claimed",
      claimedBy: options.workerId,
      claimedAt: at,
      heartbeatAt: at,
      lastActivityAt: null,
      attempts: row.job.attempts + 1,
    };
    return Promise.resolve({
      job: row.job,
      lease: { jobId: row.job.id, workerId: options.workerId, attempt: row.leaseSeq },
    });
  }

  heartbeat(lease: Lease, activityAt?: Date): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    const previous = row.job.lastActivityAt;
    const lastActivityAt =
      activityAt !== undefined && (previous === null || previous < activityAt)
        ? activityAt
        : previous;
    row.job = { ...row.job, heartbeatAt: this.clock.now(), lastActivityAt };
    return Promise.resolve(true);
  }

  finish(lease: Lease, outcome: Outcome, followUps: readonly NewJob[] = []): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    this.end(row, outcome);
    for (const job of followUps) this.upsert(job, undefined);
    return Promise.resolve(true);
  }

  fail(lease: Lease, options: FailOptions): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    const error = clipError(options.error);
    if (!options.retry) {
      this.end(row, options.outcome ?? { kind: "failed", summary: error }, error);
      return Promise.resolve(true);
    }
    const delayMs = Math.max(0, options.delaySeconds ?? 0) * 1000;
    this.backToQueue(row, new Date(this.clock.now().getTime() + delayMs), error);
    return Promise.resolve(true);
  }

  async requeueWithoutAttempt(lease: Lease, options: RequeueOptions): Promise<boolean> {
    return (await this.requeueBounded(lease, options)) !== "lease-lost";
  }

  requeueBounded(lease: Lease, options: RequeueOptions): Promise<RequeueResult> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve("lease-lost");
    if (row.requeues >= this.maxRequeues) {
      this.end(row, requeueLimitOutcome(options.reason, this.maxRequeues));
      return Promise.resolve("exhausted");
    }
    if (!this.backToQueue(row, options.availableAt, clipError(options.reason))) {
      return Promise.resolve("superseded");
    }
    row.requeues += 1;
    row.job = { ...row.job, attempts: Math.max(0, row.job.attempts - 1) };
    return Promise.resolve("requeued");
  }

  supersede(jobId: string, reason: string): Promise<boolean> {
    const row = this.rows.find(({ job }) => job.id === jobId && job.state === "claimed");
    if (row === undefined) return Promise.resolve(false);
    row.leaseSeq += 1;
    this.end(row, supersededOutcome(reason));
    return Promise.resolve(true);
  }

  supersedeQueued(threadKey: string, reason: string, kinds?: readonly JobKind[]): Promise<number> {
    const targets = this.rows.filter(
      ({ job }) =>
        job.threadKey === threadKey &&
        job.state === "queued" &&
        (kinds === undefined || kinds.includes(job.kind)),
    );
    for (const row of targets) this.end(row, supersededOutcome(reason));
    return Promise.resolve(targets.length);
  }

  reap(staleSeconds: number): Promise<ReapResult> {
    const cutoff = this.clock.now().getTime() - Math.max(0, staleSeconds) * 1000;
    return this.recover(
      ({ job }) => job.heartbeatAt !== null && job.heartbeatAt.getTime() < cutoff,
      "lease recovered: the holder stopped heartbeating",
    );
  }

  reapDeadHolders(workerIdPrefix: string, liveWorkerIds: readonly string[]): Promise<ReapResult> {
    return this.recover(
      ({ job }) =>
        job.claimedBy !== null &&
        job.claimedBy.startsWith(workerIdPrefix) &&
        !liveWorkerIds.includes(job.claimedBy),
      "lease recovered: the holding worker no longer exists",
    );
  }

  reapSilent(idleSeconds: number, kinds: readonly JobKind[]): Promise<ReapResult> {
    const cutoff = this.clock.now().getTime() - Math.max(0, idleSeconds) * 1000;
    return this.recover(({ job }) => {
      const last = job.lastActivityAt ?? job.claimedAt;
      return kinds.includes(job.kind) && last !== null && last.getTime() < cutoff;
    }, "lease recovered: the work made no progress");
  }

  stats(): Promise<QueueStats> {
    const byState: Record<JobState, number> = { queued: 0, claimed: 0, done: 0, failed: 0 };
    const queuedByKind: Partial<Record<JobKind, number>> = {};
    let oldestQueuedAt: Date | null = null;
    for (const { job } of this.rows) {
      byState[job.state] += 1;
      if (job.state !== "queued") continue;
      queuedByKind[job.kind] = (queuedByKind[job.kind] ?? 0) + 1;
      if (oldestQueuedAt === null || job.createdAt < oldestQueuedAt) oldestQueuedAt = job.createdAt;
    }
    return Promise.resolve({ byState, queuedByKind, oldestQueuedAt });
  }

  list(filter: JobFilter = {}): Promise<Job[]> {
    const limit = Math.min(1_000, Math.max(1, Math.floor(filter.limit ?? 100)));
    const jobs = this.rows
      .map((row) => row.job)
      .filter(
        (job) =>
          (filter.states === undefined || filter.states.includes(job.state)) &&
          (filter.kinds === undefined || filter.kinds.includes(job.kind)) &&
          (filter.threadKey === undefined || job.threadKey === filter.threadKey),
      )
      .reverse()
      .slice(0, limit);
    return Promise.resolve(jobs);
  }

  get(jobId: string): Promise<Job | null> {
    return Promise.resolve(this.rows.find(({ job }) => job.id === jobId)?.job ?? null);
  }

  private queuedTwin(dedupeKey: string): Row | undefined {
    return this.rows.find(({ job }) => job.state === "queued" && job.dedupeKey === dedupeKey);
  }

  private upsert(job: NewJob, availableAt: Date | undefined): EnqueueResult {
    if (job.threadKey === "") throw new Error("a job needs a non-empty threadKey");
    const at = availableAt ?? job.availableAt ?? this.clock.now();
    const twin = this.queuedTwin(job.dedupeKey);
    if (twin !== undefined) {
      const merge = this.merges[job.kind] ?? mergePayloadShallow;
      twin.job = {
        ...twin.job,
        payload: merge(twin.job.payload, job.payload),
        availableAt: at,
        deliveryId: job.deliveryId ?? twin.job.deliveryId,
      };
      return { jobId: twin.job.id, created: false };
    }
    const id = String(this.nextId);
    this.nextId += 1;
    this.rows.push({
      leaseSeq: 0,
      requeues: 0,
      job: {
        id,
        kind: job.kind,
        dedupeKey: job.dedupeKey,
        threadKey: job.threadKey,
        payload: job.payload,
        state: "queued",
        attempts: 0,
        availableAt: at,
        claimedBy: null,
        claimedAt: null,
        heartbeatAt: null,
        lastActivityAt: null,
        finishedAt: null,
        error: null,
        outcome: null,
        deliveryId: job.deliveryId ?? null,
        createdAt: this.clock.now(),
      },
    });
    return { jobId: id, created: true };
  }

  /** The row a lease still holds, or undefined when the lease is lost. */
  private held(lease: Lease): Row | undefined {
    return this.rows.find(
      (row) =>
        row.job.id === lease.jobId &&
        row.job.state === "claimed" &&
        row.job.claimedBy === lease.workerId &&
        row.leaseSeq === lease.attempt,
    );
  }

  private end(row: Row, outcome: Outcome, error?: string): void {
    const state = terminalState(outcome);
    row.job = {
      ...row.job,
      state,
      outcome,
      error: state === "failed" ? (error ?? clipError(outcome.summary)) : null,
      finishedAt: this.clock.now(),
    };
  }

  /** Queues the row again, or ends it as superseded when a queued twin holds its key. @returns false for the twin case. */
  private backToQueue(row: Row, availableAt: Date, error: string): boolean {
    if (this.queuedTwin(row.job.dedupeKey) !== undefined) {
      this.end(row, twinOutcome());
      return false;
    }
    row.job = { ...row.job, state: "queued", availableAt, error };
    return true;
  }

  private recover(isStale: (row: Row) => boolean, why: string): Promise<ReapResult> {
    const requeued: string[] = [];
    const superseded: string[] = [];
    for (const row of this.rows) {
      if (row.job.state !== "claimed" || !isStale(row)) continue;
      row.leaseSeq += 1;
      if (this.queuedTwin(row.job.dedupeKey) !== undefined) {
        this.end(row, twinOutcome());
        superseded.push(row.job.id);
        continue;
      }
      row.job = {
        ...row.job,
        state: "queued",
        claimedBy: null,
        claimedAt: null,
        heartbeatAt: null,
        lastActivityAt: null,
        error: why,
      };
      requeued.push(row.job.id);
    }
    return Promise.resolve({ requeued, superseded });
  }
}

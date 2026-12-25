import {
  REASON_ATTEMPTS_EXHAUSTED,
  REASON_CLAIMS_ABANDONED,
  clipError,
  exhaustedOutcome,
  requeueLimitOutcome,
  supersededOutcome,
  terminalState,
  twinOutcome,
} from "../../src/core/jobRow.js";
import {
  DEFAULT_MAX_ABANDONED_CLAIMS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_REQUEUES,
} from "../../src/core/storeTypes.js";
import type {
  FailOptionsWithFollowUps,
  JobStoreExt,
  JobStoreOptions,
  RequeueResult,
} from "../../src/core/storeTypes.js";
import { JOB_KINDS, mergePayloadKeepingMissing } from "../../src/core/types.js";
import type {
  ClaimOptions,
  ClaimedJob,
  Clock,
  Delivery,
  EnqueueResult,
  IngestResult,
  Job,
  JobFilter,
  JobKind,
  JobState,
  Lease,
  NewDelivery,
  NewJob,
  Outcome,
  PayloadMergers,
  QueueStats,
  ReapResult,
  RequeueOptions,
  SupersedeGuard,
} from "../../src/core/types.js";

/** A job as the fake holds it: the public row plus the counters the store keeps to itself. */
interface Row {
  job: Job;
  /** The token of the current claim; null once the lease was taken away. */
  token: string | null;
  requeues: number;
}

/**
 * The job queue in memory, with the same rules as the Postgres store: one
 * queued row per dedupe key, one claimed row per thread, leases fenced by a
 * fresh token per claim, twin-aware re-queues, bounded "not now", and claims
 * that stop a used-up job instead of handing it out.
 * It runs the same behavioural suite as the Postgres store. Time comes from
 * the injected clock.
 */
export class MemoryJobStore implements JobStoreExt {
  readonly transactionalFollowUps = true as const;

  /** Recorded deliveries, in arrival order, for assertions. */
  readonly deliveries: Delivery[] = [];
  private readonly rows: Row[] = [];
  private nextId = 1;
  private nextToken = 1;
  private readonly merges: PayloadMergers;
  private readonly maxRequeues: number;
  private readonly maxAttempts: number;
  private readonly maxAbandonedClaims: number;
  /** Claims per (thread, head, step) that have not been given back by their holder. */
  private readonly claimBudget = new Map<string, number>();

  constructor(
    private readonly clock: Pick<Clock, "now">,
    private readonly options: JobStoreOptions = {},
  ) {
    this.maxAttempts = Math.max(1, Math.floor(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS));
    this.maxAbandonedClaims = Math.max(
      1,
      Math.floor(options.maxAbandonedClaims ?? DEFAULT_MAX_ABANDONED_CLAIMS),
    );
    this.merges = options.payloadMerge ?? {};
    this.maxRequeues = Math.max(0, Math.floor(options.maxRequeues ?? DEFAULT_MAX_REQUEUES));
  }

  ingest(delivery: NewDelivery, jobs: readonly NewJob[]): Promise<IngestResult> {
    const forgeId = delivery.forgeId ?? "";
    const known = this.deliveries.some(
      (seen) => seen.deliveryId === delivery.deliveryId && (seen.forgeId ?? "") === forgeId,
    );
    if (known) {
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
    for (;;) {
      const claimed = this.claimOne(options);
      if (claimed === null) return Promise.resolve(null);
      const row = this.held(claimed.lease);
      if (row === undefined) return Promise.resolve(null);
      const reason =
        claimed.job.attempts > this.maxAttempts
          ? REASON_ATTEMPTS_EXHAUSTED
          : (this.claimBudget.get(scopeKey(claimed.job)) ?? 0) > this.maxAbandonedClaims
            ? REASON_CLAIMS_ABANDONED
            : null;
      if (reason === null) return Promise.resolve(claimed);
      const limit =
        reason === REASON_ATTEMPTS_EXHAUSTED ? this.maxAttempts : this.maxAbandonedClaims;
      row.job = { ...row.job, attempts: Math.max(0, row.job.attempts - 1) };
      this.end(row, exhaustedOutcome(reason, limit));
      for (const notice of this.options.onExhausted?.(claimed.job, reason) ?? []) {
        this.upsert(notice, undefined);
      }
    }
  }

  private claimOne(options: ClaimOptions): ClaimedJob | null {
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
    if (row === undefined) return null;
    const at = this.clock.now();
    const token = `lease-${String(this.nextToken)}`;
    this.nextToken += 1;
    row.token = token;
    row.job = {
      ...row.job,
      state: "claimed",
      claimedBy: options.workerId,
      claimedAt: at,
      heartbeatAt: at,
      lastActivityAt: null,
      attempts: row.job.attempts + 1,
    };
    const scope = scopeKey(row.job);
    this.claimBudget.set(scope, (this.claimBudget.get(scope) ?? 0) + 1);
    return {
      job: row.job,
      lease: { jobId: row.job.id, workerId: options.workerId, attempt: row.job.attempts, token },
    };
  }

  heartbeat(lease: Lease, activityAt?: Date): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    const now = this.clock.now();
    let lastActivityAt = row.job.lastActivityAt;
    if (activityAt !== undefined) {
      // Clamp to [claim, now], and never move backwards.
      const floor = (lastActivityAt ?? row.job.claimedAt ?? now).getTime();
      const claimedAt = (row.job.claimedAt ?? now).getTime();
      const clamped = Math.min(Math.max(activityAt.getTime(), claimedAt), now.getTime());
      lastActivityAt = new Date(Math.max(floor, clamped));
    }
    row.job = { ...row.job, heartbeatAt: now, lastActivityAt };
    return Promise.resolve(true);
  }

  finishWithFollowUps(
    lease: Lease,
    outcome: Outcome,
    followUps: readonly NewJob[],
  ): Promise<boolean> {
    return this.finish(lease, outcome, followUps);
  }

  finish(lease: Lease, outcome: Outcome, followUps: readonly NewJob[] = []): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    this.end(row, outcome);
    for (const job of followUps) this.upsert(job, undefined);
    return Promise.resolve(true);
  }

  fail(lease: Lease, options: FailOptionsWithFollowUps): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    const error = clipError(options.error);
    if (!options.retry) {
      this.end(row, options.outcome ?? { kind: "failed", summary: error }, error);
      for (const job of options.followUps ?? []) this.upsert(job, undefined);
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

  supersede(jobId: string, reason: string, expected: SupersedeGuard = {}): Promise<boolean> {
    const row = this.rows.find(
      ({ job, token }) =>
        job.id === jobId &&
        job.state === "claimed" &&
        (expected.attempt === undefined || expected.attempt === job.attempts) &&
        (expected.token === undefined || expected.token === token) &&
        (expected.workerId === undefined || expected.workerId === job.claimedBy),
    );
    if (row === undefined) return Promise.resolve(false);
    row.token = null;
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

  reap(staleSeconds: number, idleSeconds?: number): Promise<ReapResult> {
    const now = this.clock.now().getTime();
    const staleBefore = now - Math.max(0, staleSeconds) * 1000;
    const idleBefore = idleSeconds === undefined ? null : now - Math.max(0, idleSeconds) * 1000;
    return this.recover(
      ({ job }) => {
        if (job.heartbeatAt !== null && job.heartbeatAt.getTime() < staleBefore) return true;
        const last = job.lastActivityAt ?? job.claimedAt;
        return idleBefore !== null && last !== null && last.getTime() < idleBefore;
      },
      idleSeconds === undefined
        ? "lease recovered: the holder stopped heartbeating"
        : "lease recovered: the holder stopped heartbeating or its work made no progress",
    );
  }

  reapDeadHolders(
    hostWorkerIds: readonly string[],
    liveWorkerIds: readonly string[],
  ): Promise<ReapResult> {
    return this.recover(
      ({ job }) =>
        job.claimedBy !== null &&
        hostWorkerIds.includes(job.claimedBy) &&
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

  /** True while `lease` still holds its job; lets other fakes fence on a lease. */
  holds(lease: Lease): boolean {
    return this.held(lease) !== undefined;
  }

  private queuedTwin(dedupeKey: string): Row | undefined {
    return this.rows.find(({ job }) => job.state === "queued" && job.dedupeKey === dedupeKey);
  }

  private upsert(job: NewJob, availableAt: Date | undefined): EnqueueResult {
    if (job.threadKey === "") throw new Error("a job needs a non-empty threadKey");
    const at = availableAt ?? job.availableAt ?? this.clock.now();
    const twin = this.queuedTwin(job.dedupeKey);
    if (twin !== undefined) {
      const merge = this.merges[job.kind] ?? mergePayloadKeepingMissing;
      twin.job = {
        ...twin.job,
        payload: merge(twin.job.payload, job.payload),
        // The later of the two: a merge never cuts a backoff short.
        availableAt: new Date(
          Math.max(twin.job.availableAt.getTime(), at.getTime(), this.clock.now().getTime()),
        ),
        deliveryId: job.deliveryId ?? twin.job.deliveryId,
      };
      return { jobId: twin.job.id, created: false };
    }
    const id = String(this.nextId);
    this.nextId += 1;
    this.rows.push({
      token: null,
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
        row.token !== null &&
        row.token === lease.token,
    );
  }

  /** Gives the claim-time budget spend back: the holder released the lease by its own write. */
  private refund(row: Row): void {
    if (row.job.state !== "claimed") return;
    const scope = scopeKey(row.job);
    this.claimBudget.set(scope, Math.max(0, (this.claimBudget.get(scope) ?? 0) - 1));
  }

  private end(row: Row, outcome: Outcome, error?: string): void {
    this.refund(row);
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
    this.refund(row);
    row.job = { ...row.job, state: "queued", availableAt, error };
    return true;
  }

  private recover(isStale: (row: Row) => boolean, why: string): Promise<ReapResult> {
    const requeued: string[] = [];
    const superseded: string[] = [];
    for (const row of this.rows) {
      if (row.job.state !== "claimed" || !isStale(row)) continue;
      row.token = null;
      if (this.queuedTwin(row.job.dedupeKey) !== undefined) {
        // Not this.end(): an abandoned claim keeps its budget spend.
        row.job = {
          ...row.job,
          state: "done",
          outcome: twinOutcome(),
          error: null,
          finishedAt: this.clock.now(),
        };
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

/** The retry scope of a job: thread, the head its payload names, and its kind. */
function scopeKey(job: Job): string {
  const head = job.payload["headSha"];
  return JSON.stringify([job.threadKey, typeof head === "string" ? head : "", job.kind]);
}

import { randomUUID } from "node:crypto";

import { assertQueueable } from "../../src/core/queueSql.js";
import { claimLane, mergePayloadKeepingMissing } from "../../src/core/types.js";
import { inMemoryTransaction } from "./memoryTx.js";
import type {
  DueJobs,
  ClaimLimits,
  ClaimOptions,
  ClaimedJob,
  EffectLedger,
  EnqueueResult,
  FailOptions,
  IngestAdmission,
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
  PayloadMergers,
  QueueStats,
  ReapResult,
  RequeueOptions,
  RequeueResult,
  SupersedeGuard,
  ThreadFact,
} from "../../src/core/types.js";

type Row = { -readonly [K in keyof Job]: Job[K] } & {
  /** The token of the current claim; null while the row is not claimed. */
  token: string | null;
};

/** The thread key without its number, like the generated `job.repo_key` column. */
const repoKey = (threadKey: string): string => threadKey.replace(/#[0-9]+/u, "");

function strip(row: Row): Job {
  const job: Job & { token?: string | null } = { ...row };
  delete job.token;
  return job;
}

/**
 * An in-memory `JobStore` at contract v2. It passes the shared conformance
 * suite (`test/core/jobStoreConformance.ts`), which the Postgres store runs
 * too, so what a test learns from it holds for the real store: delivery
 * idempotency, one queued row per dedupe key merged per kind, one claimed row
 * per thread, leases fenced by a fresh token per claim, guarded supersede,
 * clamped activity, and follow-ups stored with the ending or not at all.
 * It is single-process and makes no claim about locking.
 */
export class MemoryJobStore implements JobStore {
  readonly transactionalFollowUps = true as const;
  private rows: Row[] = [];
  private readonly deliveries = new Set<string>();
  private nextId = 1;
  /** When each repository and lane was last given a claim. */
  private readonly turns = new Map<string, { served: number; priority: boolean }>();
  private lastTurn = 0;
  /** Ids of the jobs that were put back because their agents are paused. */
  private readonly agentsPaused = new Set<string>();

  constructor(
    private readonly clock: { now(): Date },
    private readonly mergers: PayloadMergers = {},
    /** Where `enqueueIfIdle` stores its fact, now. Without it a call with a fact is rejected. */
    private readonly effects?: () => Pick<EffectLedger, "reserve" | "confirm">,
  ) {}

  /** Runs `change` on the rows; when it throws, every row is as it was before. */
  private atomically<T>(change: () => T): T {
    const before = this.rows.map((row) => ({ ...row }));
    const nextId = this.nextId;
    try {
      return change();
    } catch (err) {
      this.rows = before;
      this.nextId = nextId;
      throw err;
    }
  }

  private settle<T>(change: () => T): Promise<T> {
    try {
      return Promise.resolve(this.atomically(change));
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error("job store write failed"));
    }
  }

  ingest(
    delivery: NewDelivery,
    jobs: readonly NewJob[],
    admit?: IngestAdmission,
  ): Promise<IngestResult> {
    // Delivery identity is (forge, delivery id).
    const key = JSON.stringify([delivery.forgeId ?? null, delivery.deliveryId]);
    const duplicate = { duplicate: true, deliveryId: delivery.deliveryId, jobs: [] };
    // Like the Postgres store: the admission runs first, in the transaction,
    // and what it wrote is undone when the enqueue fails.
    return inMemoryTransaction(async (tx) => {
      if (admit !== undefined && !(await admit(tx))) return duplicate;
      if (this.deliveries.has(key)) return duplicate;
      return this.settle(() => {
        const results = jobs.map((job) =>
          this.insert({ ...job, deliveryId: job.deliveryId ?? delivery.deliveryId }),
        );
        this.deliveries.add(key);
        return { duplicate: false, deliveryId: delivery.deliveryId, jobs: results };
      });
    });
  }

  enqueue(job: NewJob): Promise<EnqueueResult> {
    return this.settle(() => this.insert(job));
  }

  async enqueueIfIdle(job: NewJob, seen: readonly string[], fact?: ThreadFact): Promise<boolean> {
    const effects = this.effects?.();
    if (fact !== undefined && effects === undefined) {
      throw new Error("this store has no effect ledger to store the fact in");
    }
    const stored = await this.settle(() => {
      const moved = this.rows.some(
        ({ id, state, threadKey }) =>
          threadKey === job.threadKey &&
          (state === "queued" || state === "claimed" || !seen.includes(id)),
      );
      if (!moved) this.insert(job);
      return !moved;
    });
    if (stored && fact !== undefined && effects !== undefined) {
      const at = [job.threadKey, fact.kind, fact.key] as const;
      if ((await effects.reserve(...at, fact.head)).reserved) {
        await effects.confirm(...at, fact.detail);
      }
    }
    return stored;
  }

  enqueueAt(job: NewJob, availableAt: Date): Promise<EnqueueResult> {
    return this.settle(() => this.insert({ ...job, availableAt }));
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
        !(options.excludeKinds ?? []).includes(row.kind) &&
        !(options.excludeRepos ?? []).includes(repoKey(row.threadKey)) &&
        this.belowLimits(row, options.limits),
    );
    // The repository and lane served longest ago, then priority (at most every
    // other turn), then first in, first out (insertion order, which the stable sort keeps).
    const turnOf = (row: Row): string => `${claimLane(row.kind)} ${repoKey(row.threadKey)}`;
    const served = (row: Row): number => this.turns.get(turnOf(row))?.served ?? 0;
    const urgent = (row: Row): number =>
      Number(priority.has(row.threadKey) && this.turns.get(turnOf(row))?.priority !== true);
    candidates.sort((a, b) => {
      const [first, second] = [turnOf(a), turnOf(b)];
      if (first === second) return urgent(b) - urgent(a);
      return served(a) - served(b) || (first < second ? -1 : 1);
    });
    const row = candidates[0];
    if (row === undefined) return Promise.resolve(null);
    this.lastTurn += 1;
    this.turns.set(turnOf(row), { served: this.lastTurn, priority: urgent(row) === 1 });
    row.state = "claimed";
    this.agentsPaused.delete(row.id);
    row.attempts += 1;
    row.claimedBy = options.workerId;
    row.claimedAt = now;
    row.heartbeatAt = now;
    row.lastActivityAt = null;
    row.token = randomUUID();
    return Promise.resolve({
      job: strip(row),
      lease: {
        jobId: row.id,
        workerId: options.workerId,
        attempt: row.attempts,
        token: row.token,
      },
    });
  }

  private belowLimits(row: Row, limits: ClaimLimits | undefined): boolean {
    const lane = claimLane(row.kind);
    if (limits === undefined || lane === "short") return true;
    const running = this.rows.filter(
      (other) => other.state === "claimed" && claimLane(other.kind) === lane,
    );
    const repo = repoKey(row.threadKey);
    const cap = (limits.perRepo[repo] ?? limits.defaultRepo)[lane];
    if (running.filter((other) => repoKey(other.threadKey) === repo).length >= cap) return false;
    return lane !== "heavy" || running.length < limits.heavyTotal;
  }

  heartbeat(lease: Lease, activityAt?: Date): Promise<boolean> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve(false);
    const now = this.clock.now();
    row.heartbeatAt = now;
    if (activityAt !== undefined && !Number.isNaN(activityAt.getTime())) {
      // The caller's clock is not trusted: clamp to [claim time, now], and never move backwards.
      const floor = Math.max(
        (row.claimedAt ?? now).getTime(),
        row.lastActivityAt?.getTime() ?? Number.NEGATIVE_INFINITY,
      );
      const clamped = Math.min(Math.max(activityAt.getTime(), floor), now.getTime());
      row.lastActivityAt = new Date(clamped);
    }
    return Promise.resolve(true);
  }

  finish(lease: Lease, outcome: Outcome, followUps: readonly NewJob[] = []): Promise<boolean> {
    return this.settle(() => {
      const row = this.held(lease);
      if (row === undefined) return false;
      this.end(row, outcome.kind === "failed" ? "failed" : "done", outcome, null);
      for (const followUp of followUps) this.insert(followUp);
      return true;
    });
  }

  fail(lease: Lease, options: FailOptions): Promise<boolean> {
    return this.settle(() => {
      const row = this.held(lease);
      if (row === undefined) return false;
      if (options.retry) {
        const delayMs = (options.delaySeconds ?? 0) * 1000;
        this.requeue(row, new Date(this.clock.now().getTime() + delayMs));
        row.error = options.error;
        return true;
      }
      const outcome = options.outcome ?? { kind: "failed", summary: options.error };
      this.end(row, "failed", outcome, options.error);
      for (const followUp of options.followUps ?? []) this.insert(followUp);
      return true;
    });
  }

  requeueWithoutAttempt(lease: Lease, options: RequeueOptions): Promise<RequeueResult> {
    const row = this.held(lease);
    if (row === undefined) return Promise.resolve("lease-lost");
    this.requeue(row, options.availableAt);
    if (options.uncounted === true) row.ageFrom = options.availableAt;
    row.attempts -= 1;
    if (options.reason === "runners-paused") this.agentsPaused.add(row.id);
    return Promise.resolve(row.state === "queued" ? "requeued" : "superseded");
  }

  supersede(jobId: string, reason: string, expected: SupersedeGuard = {}): Promise<boolean> {
    const row = this.rows.find((entry) => entry.id === jobId);
    if (row?.state !== "claimed") return Promise.resolve(false);
    if (expected.attempt !== undefined && expected.attempt !== row.attempts) {
      return Promise.resolve(false);
    }
    if (expected.token !== undefined && expected.token !== row.token) {
      return Promise.resolve(false);
    }
    if (expected.workerId !== undefined && expected.workerId !== row.claimedBy) {
      return Promise.resolve(false);
    }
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

  reap(staleSeconds: number, idleSeconds?: number): Promise<ReapResult> {
    const now = this.clock.now().getTime();
    const at = (date: Date | null | undefined): number => (date ?? new Date(0)).getTime();
    return Promise.resolve(
      this.recover((row) => {
        if (at(row.heartbeatAt ?? row.claimedAt) < now - staleSeconds * 1000) return true;
        if (idleSeconds === undefined) return false;
        // Work liveness: no activity since the claim counts from the claim.
        return at(row.lastActivityAt ?? row.claimedAt) < now - idleSeconds * 1000;
      }),
    );
  }

  reapDeadHolders(
    hostWorkerIds: readonly string[],
    liveWorkerIds: readonly string[],
  ): Promise<ReapResult> {
    return Promise.resolve(
      this.recover((row) => {
        const holder = row.claimedBy ?? "";
        // Exact ids only: a prefix would let host `web-1` reap the jobs of `web-10`.
        return hostWorkerIds.includes(holder) && !liveWorkerIds.includes(holder);
      }),
    );
  }

  dueJobs(kinds: readonly JobKind[]): Promise<readonly DueJobs[]> {
    const now = this.clock.now().getTime();
    const claimed = this.rows.filter((row) => row.state === "claimed");
    const busy = new Set(claimed.map((row) => row.threadKey));
    const queued = this.rows.filter((row) => row.state === "queued" && kinds.includes(row.kind));
    const due = queued.filter((row) => row.availableAt.getTime() <= now);
    const paused = queued.filter((row) => !due.includes(row) && this.agentsPaused.has(row.id));
    const found = new Map<string, DueJobs>();
    for (const { kind, threadKey } of [...due, ...paused, ...claimed]) {
      const repo = repoKey(threadKey);
      const same = (row: Row): boolean => row.kind === kind && repoKey(row.threadKey) === repo;
      const mine = due.filter(same);
      const free = mine.filter((row) => !busy.has(row.threadKey));
      found.set(`${kind} ${repo}`, {
        ...{ repo, kind, due: mine.length, busy: mine.length - free.length },
        running: claimed.filter(same).length,
        agentsPaused: paused.filter(same).length,
        waitedSeconds: Math.max(0, ...free.map((row) => (now - row.availableAt.getTime()) / 1000)),
      });
    }
    return Promise.resolve([...found.values()]);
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
    const newestFirst = matches.reverse().map(strip);
    return Promise.resolve(
      filter.limit === undefined ? newestFirst : newestFirst.slice(0, filter.limit),
    );
  }

  get(jobId: string): Promise<Job | null> {
    const row = this.rows.find((entry) => entry.id === jobId);
    return Promise.resolve(row === undefined ? null : strip(row));
  }

  private insert(job: NewJob): EnqueueResult {
    assertQueueable(job);
    const now = this.clock.now();
    const queued = this.rows.find(
      (row) => row.state === "queued" && row.dedupeKey === job.dedupeKey,
    );
    if (queued !== undefined) {
      // Per-kind merge: a field the newer payload lacks is never dropped by accident.
      const merge = this.mergers[job.kind] ?? mergePayloadKeepingMissing;
      queued.payload = merge(queued.payload, job.payload);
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
      token: null,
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
        row.attempts === lease.attempt &&
        // A lease without a token is never honoured: the attempt number repeats after a refund.
        lease.token !== undefined &&
        row.token === lease.token,
    );
  }

  private requeue(row: Row, availableAt: Date): void {
    row.state = "queued";
    row.availableAt = availableAt;
    row.claimedBy = null;
    row.claimedAt = null;
    row.heartbeatAt = null;
    row.token = null;
  }

  private end(row: Row, state: "done" | "failed", outcome: Outcome, error: string | null): void {
    row.state = state;
    row.outcome = outcome;
    row.error = error;
    row.finishedAt = this.clock.now();
    row.claimedBy = null;
    row.token = null;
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

import { splitOutcome } from "./followUps.js";
import type { OutboxJobStore } from "./followUps.js";
import { DEFAULT_RETRY_POLICY, decideAfterError, errorText } from "./retry.js";
import type { ErrorDisposition, RetryPolicy } from "./retry.js";
import { defaultRetryScope } from "./retryBudget.js";
import type { RetryBudgetStore, RetryScopeOf } from "./retryBudget.js";
import { classifyError, LeaseLostError } from "./types.js";
import type {
  ClaimedJob,
  Clock,
  HandlerContext,
  HandlerRegistry,
  JobErrorHook,
  JobStore,
  Logger,
  NewJob,
  Outcome,
  TimerHandle,
} from "./types.js";

/** How often a running job's lease is extended unless configured otherwise. */
export const DEFAULT_HEARTBEAT_MS = 15_000;

/**
 * The slice of the job store a running job writes to. Every ending is
 * lease-fenced. Without `finishWithFollowUps` the worker enqueues the
 * follow-ups FIRST and finishes second: enqueueing is idempotent on the
 * dedupe key, so a crash in between re-runs the job rather than losing the
 * follow-up.
 */
export type JobLeaseStore = Pick<
  JobStore,
  "heartbeat" | "finish" | "fail" | "requeueWithoutAttempt" | "enqueue"
> &
  Partial<OutboxJobStore>;

/** Dependencies of {@link runJob}. */
export interface JobRunnerDeps {
  readonly store: JobLeaseStore;
  readonly registry: HandlerRegistry;
  readonly clock: Clock;
  readonly log: Logger;
  /** Called once after a job was durably recorded as failed, so one notice can be posted. */
  readonly onJobError?: JobErrorHook;
  readonly heartbeatMs?: number;
  readonly retryPolicy?: RetryPolicy;
  /**
   * Counts retries per `(thread, head, step)` instead of per job row. Without
   * it the lease's attempt number is the only budget.
   */
  readonly retryBudget?: RetryBudgetStore;
  /** Maps a job to its retry scope; defaults to `defaultRetryScope`. */
  readonly retryScope?: RetryScopeOf;
  /**
   * A rule that may end the job before its handler runs (for example an
   * event caused by the bot's own write). Returning an outcome skips the
   * handler; returning null lets it run.
   */
  readonly preflight?: (claimed: ClaimedJob) => Outcome | null | Promise<Outcome | null>;
  /**
   * Aborted when in-flight work must stop because the worker is shutting
   * down. A job interrupted this way goes back to the queue with its attempt
   * refunded; being interrupted is not the job's fault.
   */
  readonly shutdown?: AbortSignal;
}

/**
 * How one claimed job ended from the worker's point of view. `lease-lost` and
 * `write-error` mean nothing was recorded by this worker; the reaper or the
 * new lease holder owns the job.
 */
export type JobRunResult =
  | "done"
  | "ignored"
  | "superseded"
  | "failed"
  | "retry"
  | "requeued"
  | "lease-lost"
  | "write-error";

type Settled =
  | { readonly returned: true; readonly outcome: Outcome; readonly followUps: readonly NewJob[] }
  | { readonly returned: false; readonly error: unknown };

/**
 * Runs one claimed job to a recorded end: dispatches to the handler for its
 * kind, keeps the lease alive while it runs, and maps the result to exactly
 * one lease-fenced write.
 *
 * Invariants:
 * - The promise never rejects; a failure of any kind is a returned result.
 * - Once the lease is lost, nothing more is written and no hook runs.
 * - The failure hook runs only after the store confirmed the failed state
 *   (check, then act), and at most once.
 * - An error is classified by its declared class only (`decideAfterError`).
 * - Follow-up jobs are recorded with the ending, never after it.
 * - A preflight outcome ends the job without calling the handler.
 * - No state survives the call: everything the next job needs is in the store.
 */
export async function runJob(deps: JobRunnerDeps, claimed: ClaimedJob): Promise<JobRunResult> {
  const { job, lease } = claimed;
  const { store, clock } = deps;
  const heartbeatMs = deps.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
  const policy = deps.retryPolicy ?? DEFAULT_RETRY_POLICY;
  const log = deps.log.child({
    job_id: job.id,
    kind: job.kind,
    thread_key: job.threadKey,
    attempt: lease.attempt,
  });
  const startedMs = clock.now().getTime();
  const elapsed = (): number => clock.now().getTime() - startedMs;

  const controller = new AbortController();
  let leaseLost = false;
  let finished = false;
  let pendingActivity: Date | undefined;
  let timer: TimerHandle | undefined;

  const loseLease = (): void => {
    if (leaseLost) return;
    leaseLost = true;
    controller.abort(new LeaseLostError());
  };

  const beat = async (): Promise<boolean> => {
    const activityAt = pendingActivity;
    pendingActivity = undefined;
    let alive: boolean;
    try {
      alive = await store.heartbeat(lease, activityAt);
    } catch (err) {
      pendingActivity ??= activityAt;
      throw err;
    }
    if (!alive) loseLease();
    return alive;
  };

  const arm = (): void => {
    timer = clock.setTimer(() => {
      void (async () => {
        if (finished || leaseLost) return;
        try {
          await beat();
        } catch (err) {
          // One missed beat is survivable; a store that stays down gets the job reaped.
          log.event("job.heartbeat.error", { error: errorText(err) });
        }
        if (!finished && !leaseLost) arm();
      })();
    }, heartbeatMs);
  };

  const onShutdown = (): void => {
    controller.abort(new Error("worker is shutting down"));
  };
  if (deps.shutdown?.aborted === true) onShutdown();
  else deps.shutdown?.addEventListener("abort", onShutdown, { once: true });

  const ctx: HandlerContext = {
    job,
    lease,
    async heartbeat(): Promise<void> {
      if (leaseLost || !(await beat())) throw new LeaseLostError();
    },
    activity(): void {
      pendingActivity = clock.now();
    },
    log,
    signal: controller.signal,
    clock,
  };

  log.event("job.start");
  let settled: Settled;
  const handler = deps.registry.get(job.kind);
  if (handler === undefined) {
    settled = {
      returned: true,
      outcome: {
        kind: "failed",
        summary: `no handler is registered for job kind "${job.kind}"`,
        reason: "no-handler",
      },
      followUps: [],
    };
  } else {
    arm();
    try {
      const early = deps.preflight === undefined ? null : await deps.preflight(claimed);
      const split = splitOutcome(early ?? (await handler(ctx)));
      settled =
        split === null
          ? { returned: false, error: new Error("the handler returned no valid outcome") }
          : { returned: true, ...split };
    } catch (err) {
      settled = { returned: false, error: err };
    } finally {
      finished = true;
      timer?.cancel();
      deps.shutdown?.removeEventListener("abort", onShutdown);
    }
  }

  /** Performs the one write; reports a lost lease or a store error instead of throwing. */
  const write = async (
    attempt: () => Promise<boolean>,
  ): Promise<"ok" | "lease-lost" | "write-error"> => {
    try {
      if (await attempt()) return "ok";
      log.event("job.lease-lost", { duration_ms: elapsed() });
      return "lease-lost";
    } catch (err) {
      // Not retried here: the job stays claimed and the reaper recovers it.
      log.event("job.write.error", { error: errorText(err), duration_ms: elapsed() });
      return "write-error";
    }
  };

  const recordFailure = async (
    outcome: Outcome,
    error: string,
    cause: unknown,
  ): Promise<JobRunResult> => {
    const written = await write(() => store.fail(lease, { error, retry: false, outcome }));
    if (written !== "ok") return written;
    log.event("job.failed", {
      reason: outcome.reason,
      summary: outcome.summary,
      duration_ms: elapsed(),
    });
    if (deps.onJobError !== undefined) {
      try {
        await deps.onJobError(claimed, outcome, cause);
      } catch (err) {
        log.event("job.error-hook.failed", { error: errorText(err) });
      }
    }
    return "failed";
  };

  if (leaseLost) {
    log.event("job.lease-lost", { duration_ms: elapsed() });
    return "lease-lost";
  }

  if (settled.returned) {
    const { outcome, followUps } = settled;
    if (outcome.kind === "failed") {
      // A failure ends in a notice, not in more work; follow-ups do not apply.
      if (followUps.length > 0) log.event("job.followups.dropped", { count: followUps.length });
      return recordFailure(outcome, outcome.summary, undefined);
    }
    const atomic = followUps.length === 0 || store.finishWithFollowUps !== undefined;
    const written = await write(async () => {
      if (followUps.length === 0) return store.finish(lease, outcome);
      if (store.finishWithFollowUps !== undefined) {
        return store.finishWithFollowUps(lease, outcome, followUps);
      }
      // No outbox: check the lease, enqueue (idempotent on the dedupe key), then finish.
      if (!(await store.heartbeat(lease))) return false;
      for (const followUp of followUps) await store.enqueue(followUp);
      return store.finish(lease, outcome);
    });
    if (written !== "ok") return written;
    log.event(outcome.kind === "superseded" ? "job.superseded" : "job.done", {
      outcome: outcome.kind,
      reason: outcome.reason,
      summary: outcome.summary,
      follow_ups: followUps.length,
      ...(atomic ? {} : { follow_ups_atomic: false }),
      duration_ms: elapsed(),
    });
    return outcome.kind;
  }

  // Budgets are per (thread, head, step): a new job row at the same head gets no fresh budget.
  let attempt = lease.attempt;
  let notNowCount: number | undefined;
  const retryClass = classifyError(settled.error).retryClass;
  if (deps.retryBudget !== undefined) {
    const scope = (deps.retryScope ?? defaultRetryScope)(job);
    try {
      if (retryClass === "transient") {
        attempt = Math.max(attempt, await deps.retryBudget.spend(scope, "attempt"));
      } else if (retryClass === "rate-limited" || retryClass === "paused") {
        notNowCount = await deps.retryBudget.spend(scope, "not-now");
      }
    } catch (err) {
      // The ledger is unreadable: fall back to the lease's own count, which is still a bound.
      log.event("job.retry-budget.error", { error: errorText(err) });
    }
  }
  let disposition: ErrorDisposition = decideAfterError(
    settled.error,
    {
      attempt,
      createdAt: job.createdAt,
      now: clock.now(),
      ...(notNowCount === undefined ? {} : { notNowCount }),
    },
    policy,
  );
  if (
    deps.shutdown?.aborted === true &&
    disposition.action === "fail" &&
    disposition.outcome.reason === "handler-error"
  ) {
    disposition = {
      action: "requeue",
      availableAt: clock.now(),
      reason: "worker-shutdown",
      error: disposition.error,
    };
  }

  switch (disposition.action) {
    case "lease-lost":
      log.event("job.lease-lost", { duration_ms: elapsed() });
      return "lease-lost";

    case "superseded": {
      const outcome = disposition.outcome;
      const written = await write(() => store.finish(lease, outcome));
      if (written !== "ok") return written;
      log.event("job.superseded", { summary: outcome.summary, duration_ms: elapsed() });
      return "superseded";
    }

    case "retry": {
      const { delaySeconds, error } = disposition;
      const written = await write(() => store.fail(lease, { error, retry: true, delaySeconds }));
      if (written !== "ok") return written;
      log.event("job.retry", { delay_s: delaySeconds, error, duration_ms: elapsed() });
      return "retry";
    }

    case "requeue": {
      const { availableAt, reason, error } = disposition;
      const written = await write(() =>
        store.requeueWithoutAttempt(lease, { availableAt, reason }),
      );
      if (written !== "ok") return written;
      log.event("job.requeued", {
        reason,
        available_at: availableAt,
        error,
        duration_ms: elapsed(),
      });
      return "requeued";
    }

    case "fail":
      return recordFailure(disposition.outcome, disposition.error, settled.error);
  }
}

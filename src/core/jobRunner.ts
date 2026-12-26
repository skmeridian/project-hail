import type { DecisionFence } from "./decisionFence.js";
import { splitOutcome } from "./followUps.js";
import { OwnershipLostError } from "./ownershipFence.js";
import {
  DEFAULT_RETRY_POLICY,
  decideAfterError,
  errorText,
  isLastAttempt,
  isUncounted,
} from "./retry.js";
import type { ErrorDisposition, RetryPolicy } from "./retry.js";
import { LOG_LOST_FREE, logLostScope, resolveRetryScope } from "./retryBudget.js";
import type { HeadReader, RetryBudgetStore, RetryCounter, RetryScope } from "./retryBudget.js";
import { REASON_REQUEUE_LIMIT } from "./jobRow.js";
import { defaultFailureNotice, defaultReplanJob, fallbackFailureNotice } from "./jobEndings.js";
import type { FailureNoticeOf, ReplanJobOf } from "./jobEndings.js";
import { withSendCheck } from "../util/sendCheck.js";
import {
  classifyError,
  LeaseLostError,
  LeaseUnreadableError,
  LONG_KINDS,
  TransientError,
} from "./types.js";
import type {
  ClaimedJob,
  Clock,
  Handler,
  HandlerContext,
  HandlerRegistry,
  JobErrorHook,
  JobKind,
  JobStore,
  Logger,
  NewJob,
  Outcome,
  RequeueOptions,
  RequeueResult,
  TimerHandle,
} from "./types.js";

/** How often a running job's lease is extended unless configured otherwise. */
export const DEFAULT_HEARTBEAT_MS = 15_000;

/**
 * The slice of the job store a running job writes to. Every ending is
 * lease-fenced, and the store must declare `transactionalFollowUps`: the
 * follow-ups of a finish and the notice job of a failure are stored in the
 * same transaction as the ending. There is no enqueue-then-finish fallback,
 * because it leaves the follow-ups of a superseded job queued.
 */
export type JobLeaseStore = Pick<
  JobStore,
  "heartbeat" | "finish" | "fail" | "requeueWithoutAttempt"
> & { readonly transactionalFollowUps: true };

export {
  defaultFailureNotice,
  defaultReplanJob,
  fallbackFailureNotice,
  JOB_FAILED_NOTICE,
  NOTICE_BUILD_FAILED,
  PAYLOAD_HEAD_KEY,
  replanJobWith,
} from "./jobEndings.js";
export type { FailureNoticeOf, FreshHead, HeadBoundFields, ReplanJobOf } from "./jobEndings.js";

/** The reason of a shutdown signal whose worker stops because it cannot write its log. */
export class LogLostError extends Error {
  override readonly name = "LogLostError";

  constructor() {
    super("the worker cannot write its log");
  }
}

/** Dependencies of {@link runJob}. */
export interface JobRunnerDeps {
  readonly store: JobLeaseStore;
  readonly registry: HandlerRegistry;
  readonly clock: Clock;
  readonly log: Logger;
  /**
   * Builds the notice job stored with a failure; defaults to
   * {@link defaultFailureNotice}. The notice is a job in the failure's own
   * transaction, never a call made afterwards.
   */
  readonly failureNotice?: FailureNoticeOf;
  /**
   * The job that plans the thread again after a stale plan. Default
   * {@link defaultReplanJob}. It is handed the head read through `headReader`.
   */
  readonly replanJob?: ReplanJobOf;
  /**
   * Called once after a job and its notice job were durably recorded as
   * failed. For metrics and logs only: nothing a thread depends on may hang
   * on this call, because a crash right after the failure skips it.
   */
  readonly onJobError?: JobErrorHook;
  /** Called once for every run of a job, whatever came of it. For metrics only, like `onJobError`. */
  readonly onJobEnd?: JobEndHook;
  readonly heartbeatMs?: number;
  readonly retryPolicy?: RetryPolicy;
  /**
   * Counts retries per `(thread, head, step)` instead of per job row. Used
   * only together with `headReader`; without both, the lease's attempt
   * number is the only budget.
   */
  readonly retryBudget?: RetryBudgetStore;
  /**
   * Reads a thread's head from the host's snapshot; the retry scope and the
   * head of a re-plan are never taken from a payload.
   */
  readonly headReader?: HeadReader;
  /**
   * A rule that may end the job before its handler runs (for example an
   * event caused by the bot's own write). Returning an outcome skips the
   * handler; returning null lets it run.
   */
  readonly preflight?: (claimed: ClaimedJob) => Outcome | null | Promise<Outcome | null>;
  /**
   * The ownership fence the stores were built with. The whole job runs as
   * one piece of its work, so what is written after the handler (the ending
   * with its follow-ups, the retry spend) is checked against the lease
   * `preflight` bound, like the handler's own writes.
   */
  readonly decisions?: DecisionFence;
  /**
   * Aborted when in-flight work must stop because the worker is shutting
   * down. A job interrupted this way goes back to the queue with its attempt
   * refunded; being interrupted is not the job's fault. With the reason
   * {@link LogLostError} that holds only {@link LOG_LOST_FREE} times.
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

/** One run of a job, as {@link JobRunnerDeps.onJobEnd} hears of it. */
export interface JobEnd {
  readonly kind: JobKind;
  readonly result: JobRunResult;
  /** From the start of the run to its recorded end. */
  readonly durationMs: number;
}

/** Hears of every run of a job. A throw is logged and changes nothing. */
export type JobEndHook = (end: JobEnd) => void;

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
 * - Once the lease is lost, nothing more is written and no hook runs. The
 *   lease is read again before every live write of the handler to a code host;
 *   an unreadable lease counts as lost for that write.
 * - A failure and the job that posts its notice are one store write. The
 *   failure hook runs only after the store confirmed that write, at most once.
 * - Retry budget is spent only after the lease-fenced write was applied.
 * - An error is classified by its declared class only (`decideAfterError`).
 * - Follow-up jobs are recorded with the ending, never after it.
 * - A preflight outcome ends the job without calling the handler.
 * - An ending that would plan the next step after the repository was lost is
 *   not written. The job goes back to the queue, so whoever owns the
 *   repository now runs it again and plans the thread from fresh facts.
 * - No state survives the call: everything the next job needs is in the store.
 */
export async function runJob(deps: JobRunnerDeps, claimed: ClaimedJob): Promise<JobRunResult> {
  const { decisions, clock, onJobEnd } = deps;
  const startedMs = clock.now().getTime();
  const result = await (decisions === undefined
    ? runClaimed(deps, claimed)
    : decisions.run(() => runClaimed(deps, claimed)));
  try {
    const { kind } = claimed.job;
    onJobEnd?.({ kind, result, durationMs: clock.now().getTime() - startedMs });
  } catch (err) {
    deps.log.event("job.end-hook.failed", { error: errorText(err) });
  }
  return result;
}

async function runClaimed(deps: JobRunnerDeps, claimed: ClaimedJob): Promise<JobRunResult> {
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
    lastAttempt: isLastAttempt(
      { attempt: job.attempts, agentStep: LONG_KINDS.has(job.kind) },
      policy,
    ),
  };

  /**
   * Asked by the write guard before every write of the handler. A worker that
   * stalled past `jobs.lease` has lost the job to another one, and must not
   * send what it decided before.
   */
  const stillHeld = async (): Promise<void> => {
    try {
      await ctx.heartbeat();
    } catch (error) {
      if (error instanceof LeaseLostError) throw error;
      throw new LeaseUnreadableError({ cause: error });
    }
  };

  log.event("job.start");
  let settled: Settled;
  const handler: Handler =
    deps.registry.get(job.kind) ??
    (() =>
      Promise.resolve({
        kind: "failed",
        summary: `no handler is registered for job kind "${job.kind}"`,
        reason: "no-handler",
      }));
  arm();
  try {
    // First for every job, also one without a handler: its failure notice needs the lease bound.
    const early = deps.preflight === undefined ? null : await deps.preflight(claimed);
    const split = splitOutcome(early ?? (await withSendCheck(stillHeld, () => handler(ctx))));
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

  /**
   * What came of the job's one write. `requeued`, `failed` and `superseded`: it was refused
   * because the repository was lost, and this is how handing the job back ended instead.
   */
  type Written = "ok" | "requeued" | "failed" | "superseded" | "lease-lost" | "write-error";

  /** Performs the one write; reports a lost lease or a store error instead of throwing. */
  const write = async (attempt: () => Promise<boolean>): Promise<Written> => {
    try {
      if (await attempt()) return "ok";
      log.event("job.lease-lost", { duration_ms: elapsed() });
      return "lease-lost";
    } catch (err) {
      if (err instanceof OwnershipLostError) return handBack();
      // Not retried here: the job stays claimed and the reaper recovers it.
      log.event("job.write.error", { error: errorText(err), duration_ms: elapsed() });
      return "write-error";
    }
  };

  /** The repository was lost before the next step could be planned: the new owner runs this job again. */
  const handBack = async (): Promise<Written> => {
    const availableAt = new Date(clock.now().getTime() + policy.minNotNowDelaySeconds * 1000);
    const requeue = { availableAt, reason: "ownership-lost" };
    const { written, ended } = await deferJob(requeue, undefined);
    if (written !== "ok") return written;
    if (ended !== "requeued") return ended;
    log.event("job.handed-back", { reason: requeue.reason, duration_ms: elapsed() });
    return "requeued";
  };

  const tellHook = async (outcome: Outcome, cause: unknown): Promise<void> => {
    if (deps.onJobError === undefined) return;
    try {
      await deps.onJobError(claimed, outcome, cause);
    } catch (err) {
      log.event("job.error-hook.failed", { error: errorText(err) });
    }
  };

  /**
   * Defers the job, and reports how that ended. The store ends a job that was deferred too
   * often, together with its notice job: that is a failure here too, never a re-queue.
   */
  const deferJob = async (
    options: RequeueOptions,
    cause: unknown,
  ): Promise<{ written: Written; ended: "requeued" | "failed" | "superseded" }> => {
    let result: RequeueResult = "requeued";
    const written = await write(async () => {
      result = await store.requeueWithoutAttempt(lease, options);
      return result !== "lease-lost";
    });
    if (written !== "ok") return { written, ended: "requeued" };
    return { written, ended: await reportDeferral(result, options.reason, cause) };
  };

  const reportDeferral = async (
    result: RequeueResult,
    lastReason: string,
    cause: unknown,
  ): Promise<"requeued" | "failed" | "superseded"> => {
    if (result === "superseded") {
      log.event("job.superseded", {
        summary: "a queued job with the same dedupe key carries this work",
        duration_ms: elapsed(),
      });
      return "superseded";
    }
    if (result !== "exhausted") return "requeued";
    const summary = `stopped: deferred too many times (last reason: ${lastReason})`;
    log.event("job.failed", {
      reason: REASON_REQUEUE_LIMIT,
      summary,
      duration_ms: elapsed(),
    });
    await tellHook({ kind: "failed", summary, reason: REASON_REQUEUE_LIMIT }, cause);
    return "failed";
  };

  const recordFailure = async (
    outcome: Outcome,
    error: string,
    cause: unknown,
  ): Promise<JobRunResult> => {
    let notice: NewJob | null;
    try {
      notice = (deps.failureNotice ?? defaultFailureNotice)(claimed, outcome);
    } catch (err) {
      // A stop never ends with zero notices: the generic one rides in the same write.
      log.event("job.notice.build-failed", { error: errorText(err) });
      notice = fallbackFailureNotice(claimed, err);
    }
    const followUps = notice === null ? [] : [notice];
    // One write: the failed state and the job that tells a person about it.
    const written = await write(() =>
      store.fail(lease, { error, retry: false, outcome, followUps }),
    );
    if (written !== "ok") return written;
    log.event("job.failed", {
      reason: outcome.reason,
      summary: outcome.summary,
      notice_queued: notice?.kind === "run.notice",
      duration_ms: elapsed(),
    });
    await tellHook(outcome, cause);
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
    // One write: the ending and its follow-ups, or neither.
    const written = await write(() => store.finish(lease, outcome, followUps));
    if (written !== "ok") return written;
    log.event(outcome.kind === "superseded" ? "job.superseded" : "job.done", {
      outcome: outcome.kind,
      reason: outcome.reason,
      summary: outcome.summary,
      follow_ups: followUps.length,
      duration_ms: elapsed(),
    });
    return outcome.kind;
  }

  // Budgets are per (thread, head, step): a new job row at the same head gets no fresh budget.
  // The count is READ here to decide and SPENT only after the fenced write below was applied.
  let attempt = lease.attempt;
  let notNowCount: number | undefined;
  let scope: RetryScope | null = null;
  let counter: RetryCounter | null = null;
  let cause = settled.error;
  // The handler gave up because this worker stops. That is nobody's fault, and `max_deferrals` bounds it.
  const interrupted =
    deps.shutdown?.aborted === true && classifyError(cause).retryClass === "fatal";
  let lostLog: RetryScope | null = null;
  if (interrupted && deps.shutdown?.reason instanceof LogLostError) {
    // This one repeats by itself when a supervisor restarts the worker. What cannot be counted counts.
    const stops = await logLostScope(job, deps.headReader);
    let before = LOG_LOST_FREE;
    try {
      before = (await deps.retryBudget?.read(stops, "attempt")) ?? LOG_LOST_FREE;
    } catch (err) {
      log.event("job.retry-budget.error", { error: errorText(err) });
    }
    if (before < LOG_LOST_FREE) lostLog = stops;
    else cause = new TransientError("interrupted again: its worker could not write its log");
  }
  const classified = classifyError(cause);
  const { retryClass } = classified;
  const untilReset = classified.retryClass === "paused" && classified.untilReset === true;
  if (retryClass === "transient") counter = "attempt";
  // Waiting for a budget to open again is not counted, or a long one would use up the later waits.
  else if (untilReset || isUncounted(classified, clock.now())) counter = null;
  else if (retryClass === "rate-limited" || retryClass === "paused") counter = "not-now";
  if (deps.retryBudget !== undefined && deps.headReader !== undefined && counter !== null) {
    scope = await resolveRetryScope(job, deps.headReader);
    if (scope !== null) {
      try {
        const spent = (await deps.retryBudget.read(scope, counter)) + 1;
        if (counter === "attempt") attempt = Math.max(attempt, spent);
        else notNowCount = spent;
      } catch (err) {
        // The ledger is unreadable: fall back to the lease's own count, which is still a bound.
        log.event("job.retry-budget.error", { error: errorText(err) });
        scope = null;
      }
    }
  }
  const spend = async (written: Written): Promise<void> => {
    if (written !== "ok" || scope === null || counter === null) return;
    try {
      await deps.retryBudget?.spend(scope, counter);
    } catch (err) {
      // Decided under a lease that is gone: the count belongs to the new owner's attempts.
      if (err instanceof OwnershipLostError) log.event("job.retry-budget.refused", { counter });
      else log.event("job.retry-budget.error", { error: errorText(err) });
    }
  };
  let disposition: ErrorDisposition = decideAfterError(
    cause,
    {
      attempt,
      agentStep: LONG_KINDS.has(job.kind),
      ageFrom: job.ageFrom ?? job.createdAt,
      now: clock.now(),
      ...(notNowCount === undefined ? {} : { notNowCount }),
    },
    policy,
  );
  if (interrupted && retryClass === "fatal") {
    const error = errorText(cause);
    disposition = { action: "requeue", availableAt: clock.now(), reason: "worker-shutdown", error };
    [scope, counter] = [lostLog, "attempt"];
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

    case "replan": {
      // Not a failure and not a notice: the head moved under the plan. One write ends this
      // job and queues the one that plans again; a crash can never leave only one of them.
      const outcome = disposition.outcome;
      let fresh: string | null = null;
      if (deps.headReader !== undefined) {
        try {
          fresh = await deps.headReader.headOf(job.threadKey);
        } catch (err) {
          log.event("job.replan.head-unreadable", { error: errorText(err) });
        }
      }
      let again: NewJob | null;
      try {
        again = (deps.replanJob ?? defaultReplanJob)(claimed, {
          head: typeof fresh === "string" && fresh !== "" ? fresh : null,
        });
      } catch (err) {
        // Ending as superseded with no follow-up would stall the thread silently.
        log.event("job.replan.build-failed", { error: errorText(err) });
        return recordFailure(
          {
            kind: "failed",
            summary: "the job that plans this thread again could not be built",
            reason: "replan-build-failed",
          },
          "the job that plans this thread again could not be built",
          err,
        );
      }
      if (again === null) {
        // Same stall as a builder that threw: this job would end and nothing would plan the
        // thread again, with nobody told. A stop posts one notice, never zero.
        log.event("job.replan.not-built");
        return recordFailure(
          {
            kind: "failed",
            summary: "no job was built to plan this thread again",
            reason: "replan-not-built",
          },
          "no job was built to plan this thread again",
          undefined,
        );
      }
      const next = [again];
      const written = await write(() => store.finish(lease, outcome, next));
      if (written !== "ok") return written;
      log.event("job.replan", {
        reason: outcome.reason,
        follow_ups: next.length,
        duration_ms: elapsed(),
      });
      return "superseded";
    }

    case "retry": {
      const { delaySeconds, error, reason } = disposition;
      const written = await write(() =>
        store.fail(lease, {
          ...{ error, retry: true, delaySeconds },
          ...(reason === undefined ? {} : { reason }),
        }),
      );
      await spend(written);
      if (written !== "ok") return written;
      log.event("job.retry", { delay_s: delaySeconds, error, duration_ms: elapsed() });
      return "retry";
    }

    case "requeue": {
      const { availableAt, reason, error, uncounted = false } = disposition;
      const { written, ended } = await deferJob({ availableAt, reason, uncounted }, settled.error);
      // After a shutdown nothing is spent, except the count of a lost log.
      await spend(written);
      if (written !== "ok") return written;
      if (ended !== "requeued") return ended;
      log.event("job.requeued", {
        reason,
        available_at: availableAt,
        error,
        duration_ms: elapsed(),
      });
      return "requeued";
    }

    case "fail": {
      const result = await recordFailure(disposition.outcome, disposition.error, settled.error);
      // The last attempt was spent too, so a new job row at this head starts exhausted.
      await spend(result === "failed" ? "ok" : "lease-lost");
      return result;
    }
  }
}

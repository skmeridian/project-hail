import { shareClaimLimits } from "./claimLimits.js";
import type { SharedClaimLimits } from "./claimLimits.js";
import { claimableKinds } from "./handlers.js";
import { DEFAULT_HEARTBEAT_MS, LogLostError, runJob } from "./jobRunner.js";
import type { FailureNoticeOf, JobEndHook, JobRunnerDeps } from "./jobRunner.js";
import type { HeadReader, RetryBudgetStore } from "./retryBudget.js";
import { errorText } from "./retry.js";
import type { RetryPolicy } from "./retry.js";
import type {
  ClaimLimits,
  ClaimedJob,
  Clock,
  HandlerRegistry,
  JobErrorHook,
  JobKind,
  JobNeed,
  JobStore,
  JsonValue,
  Logger,
  ReapResult,
  RuntimeConfigStore,
  WorkerMode,
} from "./types.js";
import { createUnclaimedLog } from "./unclaimed.js";
import { startClaimLoop } from "./workerLoop.js";
import type { ClaimHold, ClaimLoopEnd, LongLoad, WorkerCaps } from "./workerLoop.js";

/** Idle wait between claim attempts unless configured otherwise. */
export const DEFAULT_POLL_MS = 2000;

/**
 * A claimed job whose heartbeat is older than this is considered abandoned.
 * Several missed heartbeats, so one slow write does not cost a job its lease.
 */
export const DEFAULT_STALE_SECONDS = 120;

/** Concurrency used when neither the options nor the runtime configuration say otherwise. */
export const DEFAULT_WORKER_CAPS: WorkerCaps = { total: 4, long: 2 };

/** Runtime-configuration key: jobs one worker runs at once (a non-negative integer; 0 pauses claiming). */
export const RUNTIME_KEY_MAX_JOBS = "worker.max_jobs";

/**
 * Runtime-configuration key: threads to serve first within their repository,
 * a JSON array of thread keys. Only an operator can write runtime
 * configuration, so nothing in a pull request can raise its own priority.
 */
export const RUNTIME_KEY_PRIORITY_THREADS = "queue.priority_threads";

/**
 * Runtime-configuration key: heavy jobs one worker runs at once. It overrides
 * `jobs.concurrency` while the worker runs; `jobs.max_heavy_jobs` is the
 * separate limit over all workers.
 */
export const RUNTIME_KEY_MAX_LONG_JOBS = "worker.max_long_jobs";

function capFrom(value: JsonValue | null, fallback: number | null): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : fallback;
}

/**
 * Reads the worker caps from the runtime configuration, falling back to
 * `defaults` for a key that is unset or not a non-negative integer. It reads
 * through on every call and caches nothing, so an operator's change reaches
 * every worker on every host within one poll.
 */
export async function readWorkerCaps(
  config: Pick<RuntimeConfigStore, "get">,
  defaults: WorkerCaps = DEFAULT_WORKER_CAPS,
): Promise<WorkerCaps> {
  const [total, long] = await Promise.all([
    config.get(RUNTIME_KEY_MAX_JOBS),
    config.get(RUNTIME_KEY_MAX_LONG_JOBS),
  ]);
  return { total: capFrom(total, defaults.total), long: capFrom(long, defaults.long) };
}

/** Reads {@link RUNTIME_KEY_PRIORITY_THREADS}. Unset, or anything but an array, means none. */
export async function readPriorityThreads(
  config: Pick<RuntimeConfigStore, "get">,
): Promise<readonly string[]> {
  const value = await config.get(RUNTIME_KEY_PRIORITY_THREADS);
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry !== "");
}

/**
 * Builds a worker id, `<host>:<pid>:<generation>`. The generation makes the
 * id unique per process start, so a restarted process with a recycled pid can
 * never be mistaken for the holder of an old lease.
 */
export function makeWorkerId(host: string, pid: number, generation: string): string {
  return `${workerIdPrefix(host)}${String(pid)}:${generation}`;
}

/** The prefix shared by every worker id of one host; scopes dead-holder reaping to that host. */
export function workerIdPrefix(host: string): string {
  return `${host}:`;
}

/**
 * The process id in a worker id of `host`. Null for a worker of another host,
 * an id of another form, and process 1: in a container every worker has that
 * id, so it says nothing about which process is meant.
 */
export function pidOfWorkerId(workerId: string, host: string): number | null {
  const prefix = workerIdPrefix(host);
  if (!workerId.startsWith(prefix)) return null;
  const found = /^([1-9]\d{0,9}):[^:]+$/u.exec(workerId.slice(prefix.length));
  const pid = Number(found?.[1]);
  return pid > 1 ? pid : null;
}

/** Dependencies of {@link startWorker}. Every IO boundary is passed in. */
export interface WorkerDeps {
  /** Must declare `transactionalFollowUps`; {@link startWorker} refuses any other store. */
  readonly store: JobStore;
  readonly registry: HandlerRegistry;
  readonly clock: Clock;
  readonly log: Logger;
  /** Builds the notice job stored with a failure; see `JobRunnerDeps.failureNotice`. */
  readonly failureNotice?: FailureNoticeOf;
  /** Called once per durably failed job, for metrics and logs; the notice is a job, not this hook. */
  readonly onJobError?: JobErrorHook;
  /** Called once for every run of a job, whatever came of it. For metrics only. */
  readonly onJobEnd?: JobEndHook;
  /** When given, the caps are re-read from it before every claim. */
  readonly runtimeConfig?: Pick<RuntimeConfigStore, "get">;
  /** Overload protection for heavy jobs; see `createMemoryGate`. */
  readonly holdLongClaims?: (load: LongLoad) => ClaimHold;
  /** Kinds to leave queued right now, decided outside core (for example while every runner is paused). */
  readonly excludeKinds?: () => readonly JobKind[] | Promise<readonly JobKind[]>;
  /**
   * Repositories whose jobs this worker must leave queued right now, because
   * another instance serves them; read before every claim. When the read
   * fails, nothing is left out and `preflight` decides alone.
   */
  readonly excludeRepos?: () => Promise<readonly string[]>;
  /**
   * Threads to serve first within their repository, read before every claim.
   * Default: {@link readPriorityThreads} from `runtimeConfig`, when given.
   */
  readonly priorityThreads?: () => readonly string[] | Promise<readonly string[]>;
  /** Limits counted over every worker, and the same for every worker; see `shareClaimLimits`. */
  readonly claimLimits?: SharedClaimLimits;
  /** Polled before every claim; true stops claiming. See `ClaimLoopDeps.drainRequested`. */
  readonly drainRequested?: () => boolean | Promise<boolean>;
  /** See `ClaimLoopDeps.siteSettingsChanged`. */
  readonly siteSettingsChanged?: () => Promise<boolean>;
  /** Counts retries per `(thread, head, step)`; see `RetryBudgetStore`. */
  readonly retryBudget?: RetryBudgetStore;
  /** Reads a thread's head from the host's snapshot, for the retry scope. */
  readonly headReader?: HeadReader;
  /** May end a job before its handler runs; see `JobRunnerDeps.preflight`. */
  readonly preflight?: JobRunnerDeps["preflight"];
  /** The ownership fence the stores were built with; see `JobRunnerDeps.decisions`. */
  readonly decisions?: JobRunnerDeps["decisions"];
  /** Worker ids alive on this host, for start-up reaping of jobs held by dead processes. */
  readonly liveWorkerIds?: () => Promise<readonly string[]>;
  /**
   * Every worker id this host has issued, as recorded for its worker
   * generations. With `liveWorkerIds`: jobs held by one of these ids that is
   * no longer alive are reaped at start. The match is exact, so one host
   * never reaps another host's work.
   */
  readonly hostWorkerIds?: () => Promise<readonly string[]>;
  /**
   * Hands over the waits that ran out (`WaitStore.takeExpired`, and steps that
   * no worker has started in time) and answers how many. Without it a parked thread that nobody answers stays parked.
   */
  readonly takeExpiredWaits?: () => Promise<number>;
  /**
   * Signs this process in and out where others look for it
   * (`WorkerPresenceStore`), so that an idle worker is not taken for a missing one.
   */
  readonly presence?: { announce(): Promise<void>; leave(): Promise<void> };
  /** See `JobRunnerDeps.replanJob`. */
  readonly replanJob?: JobRunnerDeps["replanJob"];
}

/** Settings of one worker process. */
export interface WorkerOptions {
  /** Unique per process start; see {@link makeWorkerId}. */
  readonly workerId: string;
  readonly mode: WorkerMode;
  /** What this host offers. Only kinds whose needs are covered are claimed. */
  readonly capabilities: ReadonlySet<JobNeed>;
  readonly pollMs?: number;
  readonly heartbeatMs?: number;
  /** Fallback caps; the runtime configuration overrides them when present. */
  readonly caps?: WorkerCaps;
  readonly retryPolicy?: RetryPolicy;
  /** Reap stale leases before the first claim. Default true. */
  readonly reapOnStart?: boolean;
  readonly staleSeconds?: number;
  /** Stop claiming at this time; see `ClaimLoopOptions.claimUntil`. */
  readonly claimUntil?: Date;
  /**
   * After `stop()`, wait this long for in-flight jobs, then abort their
   * signal. Omitted means wait for as long as they take.
   */
  readonly shutdownGraceMs?: number;
}

/** What a worker reports when it has fully stopped. */
export interface WorkerSummary {
  readonly workerId: string;
  readonly end: ClaimLoopEnd;
  /** Jobs this worker claimed and ran to their end. */
  readonly claimed: number;
}

/** A running worker. */
export interface Worker {
  /** Resolves when claiming stopped and every in-flight job ended. Never rejects. */
  readonly done: Promise<WorkerSummary>;
  /**
   * Stops claiming and lets in-flight jobs finish. With `abortInFlight` their
   * signal is aborted at once; an interrupted job returns to the queue with
   * its attempt refunded. Safe to call more than once. `logLost` says that the
   * worker stops because it cannot write its log: that would repeat after each
   * restart, so such interruptions are counted (`LOG_LOST_FREE`).
   */
  stop(options?: { readonly abortInFlight?: boolean; readonly logLost?: boolean }): void;
  /**
   * Stops claiming and ends once in-flight jobs finish, without ever aborting
   * them. The hook a supervisor calls to retire this worker generation.
   */
  requestDrain(): void;
}

/**
 * Narrows a job store to one that stores follow-ups with the ending, or
 * throws. Checked at start-up so the refusal is loud and immediate rather
 * than a thread found stuck days later.
 */
export function requireTransactionalStore<S extends JobStore>(
  store: S,
): S & { readonly transactionalFollowUps: true } {
  if (store.transactionalFollowUps !== true) {
    throw new Error(
      "this job store does not store follow-up jobs in the same transaction as the ending " +
        "(transactionalFollowUps); the worker does not start without it",
    );
  }
  return store as S & { readonly transactionalFollowUps: true };
}

/** The longest time between two reaps of a running worker. */
const MAX_REAP_EVERY_MS = 60_000;

/** A quarter of the lease, so that a dead holder's job waits little longer than its lease. */
function reapEveryMs(staleSeconds: number): number {
  return Math.min(MAX_REAP_EVERY_MS, Math.max(1000, staleSeconds * 250));
}

function reapCounts(result: ReapResult): { requeued: number; superseded: number } {
  return { requeued: result.requeued.length, superseded: result.superseded.length };
}

/**
 * Starts a worker: reaps abandoned leases, then claims and runs jobs in the
 * requested mode until stopped (`loop`), after one job (`once`), or until
 * nothing is runnable (`drain`).
 *
 * Invariants:
 * - It refuses to start on a store that does not store follow-ups with the
 *   ending in one transaction: without that a finished or failed job can
 *   leave its thread with nothing queued, or a superseded job can leave its
 *   follow-ups behind.
 * - It claims only kinds that have a handler AND that its capabilities can
 *   run; starting with nothing claimable is an error, not a silent idle loop.
 * - It keeps no state between jobs and assumes no long-lived process: every
 *   decision input is read from the store at the point of use.
 * - Jobs whose holder went silent are taken back at the start, again and
 *   again while the worker runs, before a `drain` ends on an empty queue and
 *   after the one job of `once`. A holder that dies while every other worker
 *   keeps running is recovered too, without a restart and without a tick.
 *   Several workers may reap at once: the store takes each lease only once.
 * - Waits that ran out are handed over at the same times, so a thread that
 *   waits for an answer that never comes gets its next job in every mode.
 * - The worker signs in before its first claim, renews that at least once a
 *   minute, idle or busy, and signs out when it has fully stopped.
 * - A failed reap, hand-over or sign of life is logged and never stops the
 *   worker; the next one follows.
 * - Shutdown is graceful first: claiming stops, in-flight jobs finish, and
 *   only an explicit request or the grace period aborts them.
 */
export async function startWorker(deps: WorkerDeps, options: WorkerOptions): Promise<Worker> {
  const { clock } = deps;
  const store = requireTransactionalStore(deps.store);
  const log = deps.log.child({ worker_id: options.workerId });
  const includeKinds = claimableKinds(deps.registry, options.capabilities);
  if (includeKinds.length === 0) {
    throw new Error(
      "this worker can claim nothing: no registered handler matches its capabilities",
    );
  }
  const staleSeconds = options.staleSeconds ?? DEFAULT_STALE_SECONDS;
  const fallbackCaps = options.caps ?? DEFAULT_WORKER_CAPS;

  /** Takes back jobs whose holder went silent. @returns whether any can be claimed again now. */
  const reapStale = async (source: string): Promise<boolean> => {
    try {
      const result = await store.reap(staleSeconds);
      const counts = reapCounts(result);
      for (const { jobId, kind } of result.retired ?? []) {
        log.event("job.retired", { job_id: jobId, kind });
      }
      const any = counts.requeued + counts.superseded > 0;
      if (any || source === "stale") log.event("worker.reap", { source, ...counts });
      return counts.requeued > 0;
    } catch (err) {
      log.event("worker.reap.error", { error: errorText(err) });
      return false;
    }
  };
  /** @returns whether a wait ran out, so that its follow-up can be claimed now. */
  const takeExpiredWaits = async (): Promise<boolean> => {
    try {
      const count = (await deps.takeExpiredWaits?.()) ?? 0;
      if (count > 0) log.event("worker.waits-expired", { count });
      return count > 0;
    } catch (err) {
      log.event("worker.waits-expired.error", { error: errorText(err) });
      // Some may have been handed over before the failure: worth one more look at the queue.
      return true;
    }
  };
  /** Both kinds of upkeep. @returns whether there is something new to claim. */
  const upkeep = async (source: string): Promise<boolean> => {
    const reaped = await reapStale(source);
    return (await takeExpiredWaits()) || reaped;
  };
  /** Says that this process lives, or that it ends. Nothing depends on it, so a failure is only logged. */
  const say = async (what: "announce" | "leave"): Promise<void> => {
    try {
      await deps.presence?.[what]();
    } catch (err) {
      log.event("worker.presence.error", { what, error: errorText(err) });
    }
  };
  await say("announce");
  if (options.reapOnStart !== false) {
    await upkeep("stale");
    try {
      if (deps.liveWorkerIds !== undefined && deps.hostWorkerIds !== undefined) {
        const live = [...(await deps.liveWorkerIds()), options.workerId];
        const result = await store.reapDeadHolders(await deps.hostWorkerIds(), live);
        log.event("worker.reap", { source: "dead-holders", ...reapCounts(result) });
      }
    } catch (err) {
      log.event("worker.reap.error", { error: errorText(err) });
    }
  }

  let ended = false;
  /** The last periodic look, and whether it left something new to claim. */
  let reaping: Promise<boolean> = Promise.resolve(false);
  let reapTimer: { cancel(): void } | undefined;
  // The timer keeps no state: a process that dies with it loses nothing.
  const reapLater = (): void => {
    if (ended) return;
    reapTimer = clock.setTimer(() => {
      reaping = say("announce")
        .then(() => upkeep("periodic"))
        .then((found) => {
          reapLater();
          return found;
        });
    }, reapEveryMs(staleSeconds));
  };

  const shutdown = new AbortController();
  const runtimeConfig = deps.runtimeConfig;
  const priorityThreads = async (): Promise<readonly string[]> => {
    try {
      if (deps.priorityThreads !== undefined) return await deps.priorityThreads();
      return runtimeConfig === undefined ? [] : await readPriorityThreads(runtimeConfig);
    } catch (err) {
      // Priority only changes the order, so a failed read must not stop claiming.
      log.event("worker.priority.error", { error: errorText(err) });
      return [];
    }
  };
  const foreignRepos = async (): Promise<readonly string[]> => {
    try {
      return (await deps.excludeRepos?.()) ?? [];
    } catch (err) {
      log.event("worker.claim.repos.error", { error: errorText(err) });
      return [];
    }
  };
  const claimLimits =
    deps.claimLimits === undefined
      ? null
      : await shareClaimLimits(deps.claimLimits, options.workerId, log);
  let limitsInForce: ClaimLimits | null = null;
  let excludeRepos: readonly string[] = [];
  const loop = startClaimLoop(
    {
      claim: async (excludeKinds) => {
        const claim = async (): Promise<ClaimedJob | null> => {
          limitsInForce = claimLimits === null ? null : await claimLimits();
          excludeRepos = await foreignRepos();
          return store.claim({
            workerId: options.workerId,
            includeKinds,
            excludeKinds,
            excludeRepos,
            priorityThreads: await priorityThreads(),
            ...(limitsInForce === null ? {} : { limits: limitsInForce }),
          });
        };
        const claimed = await claim();
        if (claimed !== null || options.mode === "loop") return claimed;
        // An empty queue ends these modes, so look once more for what a dead holder or a wait left.
        // A periodic look at the same moment may have found it first.
        const found = await upkeep("idle");
        return found || (await reaping) ? claim() : null;
      },
      runJob: (claimed) =>
        runJob(
          {
            store,
            registry: deps.registry,
            clock,
            log,
            heartbeatMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
            shutdown: shutdown.signal,
            ...(deps.onJobError === undefined ? {} : { onJobError: deps.onJobError }),
            ...(deps.onJobEnd === undefined ? {} : { onJobEnd: deps.onJobEnd }),
            ...(options.retryPolicy === undefined ? {} : { retryPolicy: options.retryPolicy }),
            ...(deps.retryBudget === undefined ? {} : { retryBudget: deps.retryBudget }),
            ...(deps.headReader === undefined ? {} : { headReader: deps.headReader }),
            ...(deps.failureNotice === undefined ? {} : { failureNotice: deps.failureNotice }),
            ...(deps.replanJob === undefined ? {} : { replanJob: deps.replanJob }),
            ...(deps.preflight === undefined ? {} : { preflight: deps.preflight }),
            ...(deps.decisions === undefined ? {} : { decisions: deps.decisions }),
          },
          claimed,
        ),
      caps: () =>
        runtimeConfig === undefined ? fallbackCaps : readWorkerCaps(runtimeConfig, fallbackCaps),
      noteUnclaimed: createUnclaimedLog({
        dueJobs: () => store.dueJobs(includeKinds),
        rules: () => ({ limits: limitsInForce, excludeRepos }),
        ...{ clock, log },
      }),
      clock,
      log,
      ...(deps.holdLongClaims === undefined ? {} : { holdLongClaims: deps.holdLongClaims }),
      ...(deps.excludeKinds === undefined ? {} : { excludeKinds: deps.excludeKinds }),
      ...(deps.drainRequested === undefined ? {} : { drainRequested: deps.drainRequested }),
      ...(deps.siteSettingsChanged === undefined
        ? {}
        : { siteSettingsChanged: deps.siteSettingsChanged }),
    },
    {
      mode: options.mode,
      pollMs: options.pollMs ?? DEFAULT_POLL_MS,
      ...(options.claimUntil === undefined ? {} : { claimUntil: options.claimUntil }),
    },
  );
  log.event("worker.start", { mode: options.mode, kinds: includeKinds });
  reapLater();

  let graceTimer: { cancel(): void } | undefined;
  const done = loop.done.then(async (summary) => {
    ended = true;
    graceTimer?.cancel();
    reapTimer?.cancel();
    // The caller closes the database next.
    await reaping;
    if (summary.end === "once") await upkeep("end");
    await say("leave");
    log.event("worker.stop", { end: summary.end, claimed: summary.claimed });
    return { workerId: options.workerId, end: summary.end, claimed: summary.claimed };
  });

  return {
    done,
    requestDrain(): void {
      loop.requestDrain();
    },
    stop(stopOptions): void {
      loop.stop();
      if (stopOptions?.abortInFlight === true) {
        shutdown.abort(stopOptions.logLost === true ? new LogLostError() : undefined);
      } else if (!ended && options.shutdownGraceMs !== undefined && graceTimer === undefined) {
        graceTimer = clock.setTimer(() => {
          shutdown.abort();
        }, options.shutdownGraceMs);
      }
    },
  };
}

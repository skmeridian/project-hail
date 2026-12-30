import { errorText } from "./retry.js";
import { HEAVY_KINDS } from "./types.js";
import type { ClaimedJob, Clock, JobKind, Logger, WorkerMode } from "./types.js";
import type { ClaimLook, HeavyClosed } from "./unclaimed.js";

/**
 * How many jobs one worker runs at once. `null` means no cap; `0` means the
 * lane is closed. `long` bounds only the long (agent) kinds, so a full long
 * lane never stops short jobs from being claimed.
 */
export interface WorkerCaps {
  readonly total: number | null;
  readonly long: number | null;
}

/** The caps used until the first successful read: one job at a time. */
export const CONSERVATIVE_CAPS: WorkerCaps = { total: 1, long: 1 };

/** A reason to hold off claiming for now, with a stable code for the log. */
export type ClaimHold = { readonly hold: false } | { readonly hold: true; readonly reason: string };

/** What this worker is doing at the moment it asks whether to take on another heavy job. */
export interface LongLoad {
  /** Long jobs ({@link HEAVY_KINDS}) this worker is running. Always at least 1 when the gate is asked. */
  readonly running: number;
  /** How many of them started less than {@link LONG_START_WINDOW_MS} ago and are still growing. */
  readonly starting: number;
}

/** How long after its start a heavy job counts as still growing towards its full memory use. */
export const LONG_START_WINDOW_MS = 60_000;
/** How often a running process looks whether other settings count now. */
export const SITE_SETTINGS_LOOK_MS = 15_000;

/** Everything the claim loop needs, injected so it runs without a database or an agent. */
export interface ClaimLoopDeps {
  /** Claims the next runnable job that is not of an excluded kind, or null when there is none. */
  claim(excludeKinds: readonly JobKind[]): Promise<ClaimedJob | null>;
  /** Runs one claimed job to its recorded end. Expected never to reject. */
  runJob(claimed: ClaimedJob): Promise<unknown>;
  /** Read before every claim, so a changed cap takes effect within one poll. */
  caps(): WorkerCaps | Promise<WorkerCaps>;
  /**
   * Overload protection (memory) for long kinds only: while it holds, short
   * jobs are still claimed. Consulted only while a long job is in flight, so
   * it can slow heavy work down and never stop it.
   */
  holdLongClaims?(load: LongLoad): ClaimHold;
  /** Kinds to leave in the queue right now (for example long kinds while every runner is paused). */
  excludeKinds?(): readonly JobKind[] | Promise<readonly JobKind[]>;
  /**
   * Polled before every claim: true means an operator or a supervisor asked
   * this worker to stop claiming (the request lives in the store, so it
   * reaches any host). An unreadable request is treated as absent.
   */
  drainRequested?(): boolean | Promise<boolean>;
  /**
   * Whether other settings count now; asked in `loop` only. `true` closes the
   * long lane, and when no long job runs any more the worker drains. Must not throw.
   */
  siteSettingsChanged?(): Promise<boolean>;
  /** Called when a place was free and nothing was claimed, to say why; see `createUnclaimedLog`. */
  noteUnclaimed?(look: ClaimLook): Promise<void>;
  readonly clock: Clock;
  readonly log: Logger;
}

/** Fixed settings of one claim loop. */
export interface ClaimLoopOptions {
  readonly mode: WorkerMode;
  /** Idle wait between claim attempts, in milliseconds. */
  readonly pollMs: number;
  /**
   * Stop claiming at this time and let in-flight jobs finish. For hosts with
   * a hard execution limit (a function invocation, a scheduled container).
   */
  readonly claimUntil?: Date;
}

/**
 * Why the loop stopped claiming.
 *
 * - `stopped`: `stop()` was called.
 * - `drain-requested`: `requestDrain()` was called or the polled drain request was set.
 * - `once`: mode `once` claimed its one job.
 * - `idle`: mode `once` found nothing runnable.
 * - `drained`: mode `drain` found nothing runnable and nothing in flight.
 * - `deadline`: `claimUntil` passed.
 * - `paused`: mode `once` or `drain` met a total cap of zero.
 * - `claim-error`: mode `once` or `drain` could not read the queue.
 * - `crashed`: the loop itself failed unexpectedly; the caller should exit non-zero.
 */
export type ClaimLoopEnd =
  | "stopped"
  | "drain-requested"
  | "once"
  | "idle"
  | "drained"
  | "deadline"
  | "paused"
  | "claim-error"
  | "crashed";

/** What a finished claim loop reports. */
export interface ClaimLoopSummary {
  readonly end: ClaimLoopEnd;
  /** Jobs this loop claimed and ran to their end. */
  readonly claimed: number;
}

/** A running claim loop. */
export interface ClaimLoop {
  /** Resolves when claiming stopped and every in-flight job ended. Never rejects. */
  readonly done: Promise<ClaimLoopSummary>;
  /** Stops claiming. In-flight jobs are left to finish. Safe to call more than once. */
  stop(): void;
  /**
   * Asks the loop to stop claiming and end once in-flight jobs finish, exactly
   * as a polled drain request would. Unlike `stop` it is never followed by an
   * abort of in-flight work. Safe to call more than once.
   */
  requestDrain(): void;
}

function normaliseCap(value: number | null): number | null {
  if (value === null) return null;
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/**
 * Starts the claim loop: read the caps, claim, start the job without waiting
 * for it, repeat. The loop holds no state that matters: jobs, leases and caps
 * all live in the store, so the process may stop at any point.
 *
 * Invariants:
 * - A job that was claimed is always run, even when a stop arrives meanwhile.
 * - The loop cannot be killed by a job or by a failing dependency: a claim or
 *   caps error is logged and treated as "nothing to do now".
 * - A full long lane and a memory hold exclude only long kinds; short jobs keep flowing.
 * - `once` claims at most one job; `drain` exits only when nothing is
 *   runnable and nothing is in flight, so follow-up jobs of a thread are run.
 *   An empty claim counts only when no job ended while it ran.
 * - `done` resolves only after every started job has ended.
 */
export function startClaimLoop(deps: ClaimLoopDeps, options: ClaimLoopOptions): ClaimLoop {
  const { clock, log } = deps;
  const { mode } = options;
  const inFlight = new Set<Promise<void>>();
  /** Start times of the long jobs in flight, one entry per job. */
  const longStarts = new Set<{ readonly at: number }>();
  let claimedCount = 0;
  let endedCount = 0;
  let stopped = false;
  let draining = false;
  let wake: (() => void) | null = null;
  let lastCaps = CONSERVATIVE_CAPS;
  let heldFor: string | null = null;
  let siteChanged = false;
  let siteLookAt = 0;

  /** Waits one poll, or less when a job ends or a stop arrives. */
  const wait = async (): Promise<void> => {
    const sleepAbort = new AbortController();
    const woken = new Promise<void>((resolve) => {
      wake = resolve;
    });
    await Promise.race([
      clock.sleep(options.pollMs, sleepAbort.signal).catch(() => undefined),
      woken,
    ]);
    wake = null;
    sleepAbort.abort();
  };

  const readCaps = async (): Promise<WorkerCaps> => {
    try {
      const caps = await deps.caps();
      lastCaps = { total: normaliseCap(caps.total), long: normaliseCap(caps.long) };
    } catch (err) {
      log.event("worker.caps.error", { error: errorText(err) });
    }
    return lastCaps;
  };

  const launch = (claimed: ClaimedJob): void => {
    const isLong = HEAVY_KINDS.has(claimed.job.kind);
    const start = { at: clock.now().getTime() };
    if (isLong) longStarts.add(start);
    claimedCount += 1;
    const task: Promise<void> = Promise.resolve()
      .then(() => deps.runJob(claimed))
      .then(
        () => undefined,
        (err: unknown) => {
          // Caught before `finally` so a task in `inFlight` can never reject.
          log.event("job.crash", {
            job_id: claimed.job.id,
            kind: claimed.job.kind,
            thread_key: claimed.job.threadKey,
            error: errorText(err),
          });
        },
      )
      .finally(() => {
        inFlight.delete(task);
        endedCount += 1;
        longStarts.delete(start);
        wake?.();
      });
    inFlight.add(task);
  };

  const noteHold = (reason: string | null): void => {
    if (reason === heldFor) return;
    if (reason === null) log.event("worker.claim.resume", { was: heldFor });
    else log.event("worker.claim.hold", { reason, long_in_flight: longStarts.size });
    heldFor = reason;
  };

  /** Why long kinds stay in the queue for now, or null when they may be claimed. */
  const longLaneClosed = (cap: number | null): HeavyClosed | null => {
    if (siteChanged) return "site_changed";
    if (cap === 0) return "worker_paused";
    if (cap !== null && longStarts.size >= cap) return "worker_limit";
    let hold: ClaimHold = { hold: false };
    if (longStarts.size > 0 && deps.holdLongClaims !== undefined) {
      const since = clock.now().getTime() - LONG_START_WINDOW_MS;
      const starting = [...longStarts].filter(({ at }) => at > since).length;
      try {
        hold = deps.holdLongClaims({ running: longStarts.size, starting });
      } catch (err) {
        // A broken gate fails closed while an agent runs and never holds a worker without one,
        // so overload protection cannot be skipped and cannot become an outage.
        log.event("worker.claim.gate.error", { error: errorText(err) });
        hold = { hold: true, reason: "gate-error" };
      }
    }
    noteHold(hold.hold ? hold.reason : null);
    return hold.hold ? "memory" : null;
  };

  /** A failure to find the reasons is logged; it never stops the loop. */
  const noteUnclaimed = async (look: ClaimLook): Promise<void> => {
    try {
      await deps.noteUnclaimed?.(look);
    } catch (err) {
      log.event("worker.claim.waiting.error", { error: errorText(err) });
    }
  };

  const loop = async (): Promise<ClaimLoopEnd> => {
    for (;;) {
      if (stopped) return "stopped";
      if (
        mode === "loop" &&
        deps.siteSettingsChanged !== undefined &&
        clock.now().getTime() >= siteLookAt
      ) {
        siteLookAt = clock.now().getTime() + SITE_SETTINGS_LOOK_MS;
        siteChanged = await deps.siteSettingsChanged();
      }
      if (siteChanged && longStarts.size === 0) draining = true;
      if (options.claimUntil !== undefined && clock.now() >= options.claimUntil) {
        return "deadline";
      }

      if (!draining && deps.drainRequested !== undefined) {
        try {
          draining = await deps.drainRequested();
        } catch (err) {
          log.event("worker.drain.error", { error: errorText(err) });
        }
      }
      if (stopped) return "stopped";
      if (draining) return "drain-requested";

      const caps = await readCaps();
      if (stopped) return "stopped";
      if (draining) return "drain-requested";
      if (caps.total !== null && inFlight.size >= caps.total) {
        const last = inFlight.size === 0 && mode !== "loop";
        if (caps.total === 0) {
          await noteUnclaimed({ excluded: [], heavyClosed: null, paused: true, last });
        }
        if (last) return "paused";
        await wait();
        continue;
      }

      let claimed: ClaimedJob | null;
      let excluded: readonly JobKind[];
      let heavyClosed: HeavyClosed | null;
      const endedBefore = endedCount;
      try {
        excluded = (await deps.excludeKinds?.()) ?? [];
        const exclude = new Set<JobKind>(excluded);
        heavyClosed = longLaneClosed(caps.long);
        if (heavyClosed !== null) {
          for (const kind of HEAVY_KINDS) exclude.add(kind);
        }
        claimed = await deps.claim([...exclude]);
      } catch (err) {
        log.event("claim.error", { error: errorText(err) });
        if (mode !== "loop") return "claim-error";
        await wait();
        continue;
      }

      if (claimed === null) {
        const last = mode === "once" || (mode === "drain" && inFlight.size === 0);
        await noteUnclaimed({ excluded, heavyClosed, paused: false, last });
        if (mode === "once") return "idle";
        // A job that ended since the claim began has queued its next step, which the claim may have
        // missed. Ask again: a drain would otherwise end with that step left in the queue.
        if (endedCount !== endedBefore) continue;
        if (mode === "drain" && inFlight.size === 0) return "drained";
        await wait();
        continue;
      }

      launch(claimed);
      if (mode === "once") return "once";
    }
  };

  const done = loop()
    .catch((err: unknown): ClaimLoopEnd => {
      log.event("worker.loop.crash", { error: errorText(err) });
      return "crashed";
    })
    .then(async (end) => {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
      return { end, claimed: claimedCount };
    });

  return {
    done,
    stop(): void {
      stopped = true;
      wake?.();
    },
    requestDrain(): void {
      draining = true;
      wake?.();
    },
  };
}

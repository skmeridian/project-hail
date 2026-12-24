/**
 * Breakers as assignment uses them. A breaker is an open pause on a runner or
 * on a wider scope, stored in Postgres behind the core `BreakerStore` so every
 * worker on every host sees the same pauses. This module reads them, decides
 * which ones block a given runner, and turns a classified run failure into
 * the event the exhaustion policy decides on. The decisions are pure; the
 * only IO is the one store read in {@link readBreakers}.
 *
 * A breaker affects agent work only. Nothing here is consulted for ingest or
 * for short jobs.
 */
import type {
  BreakerRecord,
  BreakerStore,
  ExhaustionAction,
  ExhaustionEvent,
  JsonObject,
} from "../core/types.js";
import type { FailureVerdict } from "./types.js";

/**
 * The reason code of a record that does not pause its runner but makes it run
 * with cheaper settings. Its `detail` carries `model` and/or `effort`.
 */
export const DOWNGRADE_REASON = "downgrade";

/** Cheaper settings applied to a runner by the exhaustion policy. */
export interface Downgrade {
  readonly model?: string;
  readonly effort?: string;
}

/** The thread an assignment is for; selects which thread and repository breakers apply. */
export interface BreakerSubject {
  readonly threadKey: string;
  readonly repo: string;
}

/** True while a breaker is in force: no end time (a human must resume), or an end time still ahead. */
export function isOpen(breaker: BreakerRecord, now: Date): boolean {
  return breaker.until === null || breaker.until.getTime() > now.getTime();
}

/**
 * Keeps the breakers that can affect one thread's agent work: every runner
 * and global breaker, and the repository and thread breakers that name this
 * thread. A breaker for another thread or repository must never pause this one.
 */
export function relevantBreakers(
  breakers: readonly BreakerRecord[],
  subject: BreakerSubject,
  now: Date,
): BreakerRecord[] {
  return breakers.filter((breaker) => {
    if (!isOpen(breaker, now)) return false;
    if (breaker.scope === "repo") return breaker.scopeId === subject.repo;
    if (breaker.scope === "thread") return breaker.scopeId === subject.threadKey;
    return breaker.scope === "runner" || breaker.scope === "global";
  });
}

/**
 * Reads the open breakers for one thread, fresh from the store. A store
 * error propagates: without a readable store nobody knows what is paused, so
 * the job must retry rather than run on a paused runner.
 */
export async function readBreakers(
  store: BreakerStore,
  subject: BreakerSubject,
  now: Date,
): Promise<BreakerRecord[]> {
  return relevantBreakers(await store.listOpen(now), subject, now);
}

/** True for a record that pauses, as opposed to one that only downgrades. */
export function isPause(breaker: BreakerRecord): boolean {
  return breaker.reason !== DOWNGRADE_REASON;
}

/**
 * The breaker that pauses a runner, or `undefined` when it may run. Any
 * pausing breaker that is not runner-scoped (global, repository, thread)
 * pauses every runner; callers pass only breakers relevant to the thread.
 * A wider scope is reported first because resuming the runner would not help.
 */
export function pauseFor(
  breakers: readonly BreakerRecord[],
  runnerId: string,
): BreakerRecord | undefined {
  const pauses = breakers.filter(isPause);
  return (
    pauses.find((breaker) => breaker.scope !== "runner") ??
    pauses.find((breaker) => breaker.scope === "runner" && breaker.scopeId === runnerId)
  );
}

/** The downgrade in force for a runner, or `undefined`. Only string settings are read from `detail`. */
export function downgradeFor(
  breakers: readonly BreakerRecord[],
  runnerId: string,
): Downgrade | undefined {
  const record = breakers.find(
    (breaker) =>
      breaker.reason === DOWNGRADE_REASON &&
      breaker.scope === "runner" &&
      breaker.scopeId === runnerId,
  );
  if (record === undefined) return undefined;
  const { model, effort } = record.detail;
  return {
    ...(typeof model === "string" && model !== "" ? { model } : {}),
    ...(typeof effort === "string" && effort !== "" ? { effort } : {}),
  };
}

/**
 * Turns a classified run failure into the event the exhaustion policy decides
 * on, or `null` when the failure is not exhaustion. `capacity`, `launch` and
 * ordinary failures are never exhaustion: they are retried or reported, and
 * must not pause a runner. A local runner has no usage window, so a
 * `usage-exhausted` report from one is not exhaustion either.
 */
export function exhaustionEventFor(
  runnerId: string,
  failure: FailureVerdict,
  local: boolean,
): ExhaustionEvent | null {
  const reason = failure.class;
  if (reason !== "usage-exhausted" && reason !== "auth" && reason !== "outdated") return null;
  if (local && reason === "usage-exhausted") return null;
  return {
    kind: "provider",
    runner: runnerId,
    reason,
    ...(failure.resetAt === undefined ? {} : { resetAt: failure.resetAt }),
  };
}

/** Timing used when a pause has no stated end. */
export interface PauseTiming {
  /** How long to wait before the next cheap resume probe. */
  readonly reprobeMs: number;
}

/**
 * The breaker record to open for a `pause` or `downgrade` action, or `null`
 * for an action that opens none. Pure: the caller writes it with
 * `BreakerStore.open`, which replaces any record for the same scope, so
 * applying the same action twice is harmless.
 *
 * - pause until `reset`: until the provider's stated time when one is known
 *   and still ahead; otherwise open-ended with a probe scheduled.
 * - pause for a duration: until then, no probe.
 * - pause until `manual`: open-ended, no probe; only a human resumes it.
 * - downgrade: a non-pausing record carrying the cheaper settings.
 */
export function breakerFor(
  action: ExhaustionAction,
  event: ExhaustionEvent,
  now: Date,
  timing: PauseTiming,
): Omit<BreakerRecord, "openedAt"> | null {
  const reason = event.kind === "provider" ? event.reason : "budget";
  if (action.kind === "downgrade") {
    if (event.kind !== "provider") return null;
    const detail: JsonObject = {
      cause: reason,
      ...(action.model === undefined ? {} : { model: action.model }),
      ...(action.effort === undefined ? {} : { effort: action.effort }),
    };
    return {
      scope: "runner",
      scopeId: event.runner,
      reason: DOWNGRADE_REASON,
      until: null,
      nextProbeAt: new Date(now.getTime() + timing.reprobeMs),
      detail,
    };
  }
  if (action.kind !== "pause") return null;
  const base = { scope: action.scope, scopeId: action.scopeId ?? "", reason, detail: {} };
  if (action.until.kind === "manual") return { ...base, until: null, nextProbeAt: null };
  if (action.until.kind === "duration") {
    return { ...base, until: new Date(now.getTime() + action.until.ms), nextProbeAt: null };
  }
  const resetAt = event.kind === "provider" ? event.resetAt : (event.status.resetsAt ?? undefined);
  if (resetAt !== undefined && resetAt.getTime() > now.getTime()) {
    return { ...base, until: resetAt, nextProbeAt: null };
  }
  return { ...base, until: null, nextProbeAt: new Date(now.getTime() + timing.reprobeMs) };
}

/**
 * Resumes a runner by hand: closes its pause and any downgrade.
 *
 * @returns false when nothing was open, so a repeated resume is harmless.
 */
export function resumeRunner(
  store: BreakerStore,
  runnerId: string,
  actor: string,
): Promise<boolean> {
  return store.close("runner", runnerId, actor);
}

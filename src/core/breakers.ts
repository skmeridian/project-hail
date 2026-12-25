/**
 * Breakers: durable "no agent work here for now" switches, and the pure rules
 * for reading them.
 *
 * A breaker pauses a scope (a runner, a repository, a thread or everything)
 * after a provider or a budget ran out. The record and the basic store are
 * contracts in `./types.ts`; this file adds the rules for how a breaker ends
 * and the store operations the budget module needs on top.
 *
 * Short work (routing, gates, merges) never consults breakers; only agent
 * work does.
 */
import type { BreakerRecord, BreakerStore, BudgetScope, NewBreaker } from "./types.js";

/**
 * How a breaker closes again, derived from its record:
 * - `time`: `until` is set; the breaker stops blocking at that instant.
 * - `probe`: no end is known but `nextProbeAt` is set; a cheap check runs
 *   then, success closes the breaker and failure schedules the next probe.
 * - `manual`: neither is set; only an operator closes it.
 */
export type BreakerResume = "time" | "probe" | "manual";

/** Derives how a breaker ends from its record. */
export function breakerResume(
  breaker: Pick<BreakerRecord, "until" | "nextProbeAt">,
): BreakerResume {
  if (breaker.until !== null) return "time";
  return breaker.nextProbeAt === null ? "manual" : "probe";
}

/** What an open breaker means at a given instant. */
export type BreakerStatus = "blocking" | "probe-due" | "expired";

/**
 * Classifies a breaker at `now`. `probe-due` still blocks ordinary work: only
 * the probe itself may run. `expired` means a timed pause is over.
 */
export function breakerStatus(
  breaker: Pick<BreakerRecord, "until" | "nextProbeAt">,
  now: Date,
): BreakerStatus {
  const t = now.getTime();
  if (breaker.until !== null) return breaker.until.getTime() <= t ? "expired" : "blocking";
  if (breaker.nextProbeAt !== null && breaker.nextProbeAt.getTime() <= t) return "probe-due";
  return "blocking";
}

/** The work a breaker might pause. */
export interface BreakerSubject {
  readonly threadKey?: string;
  readonly repo?: string;
  readonly runner?: string;
}

/** The breaker scopes that can pause a piece of agent work, widest first. */
export function breakerScopesFor(
  subject: BreakerSubject,
): { readonly scope: BudgetScope; readonly scopeId: string }[] {
  const scopes: { scope: BudgetScope; scopeId: string }[] = [{ scope: "global", scopeId: "" }];
  if (subject.repo !== undefined) scopes.push({ scope: "repo", scopeId: subject.repo });
  if (subject.runner !== undefined) scopes.push({ scope: "runner", scopeId: subject.runner });
  if (subject.threadKey !== undefined) scopes.push({ scope: "thread", scopeId: subject.threadKey });
  return scopes;
}

/**
 * Finds the breaker that pauses a piece of agent work, if any: the widest
 * open breaker among the subject's scopes that has not expired.
 */
export function blockingBreaker(
  breakers: readonly BreakerRecord[],
  subject: BreakerSubject,
  now: Date,
): BreakerRecord | null {
  for (const { scope, scopeId } of breakerScopesFor(subject)) {
    const found = breakers.find(
      (b) => b.scope === scope && b.scopeId === scopeId && breakerStatus(b, now) !== "expired",
    );
    if (found !== undefined) return found;
  }
  return null;
}

/** Failed probes recorded on a breaker since it opened. */
export function probeAttempts(breaker: Pick<BreakerRecord, "detail">): number {
  const value = breaker.detail["probeAttempts"];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** Spacing of re-probes while a breaker stays open. */
export interface ProbeSchedule {
  /** Delay before the first re-probe, in seconds. */
  readonly baseSeconds: number;
  /** Upper bound of the delay, in seconds. */
  readonly maxSeconds: number;
}

/** Default re-probe spacing: 15 minutes, doubling up to 6 hours. */
export const DEFAULT_PROBE_SCHEDULE: ProbeSchedule = Object.freeze({
  baseSeconds: 900,
  maxSeconds: 21_600,
});

/**
 * When to probe next after `failedAttempts` failed probes: exponential backoff
 * from `baseSeconds`, capped at `maxSeconds`. Probes must stay cheap and rare;
 * a probe that hammers an exhausted provider only prolongs the outage.
 */
export function nextProbeAt(
  now: Date,
  failedAttempts: number,
  schedule: ProbeSchedule = DEFAULT_PROBE_SCHEDULE,
): Date {
  const attempts = Math.max(0, Math.min(30, Math.floor(failedAttempts)));
  const seconds = Math.min(schedule.baseSeconds * 2 ** attempts, schedule.maxSeconds);
  return new Date(now.getTime() + seconds * 1000);
}

/**
 * The breaker operations the budget module needs beyond the basic contract.
 *
 * Invariants every implementation keeps:
 * - `openIfAbsent` never replaces an open breaker, so the caller that gets
 *   `true` is the only one that notifies.
 * - `claimProbe` hands a due probe to exactly one caller, however many
 *   workers ask at the same moment.
 *
 * Callers fail closed: if breakers cannot be read, agent work is treated as
 * paused and the job is re-queued without spending an attempt.
 */
export interface ProbingBreakerStore extends BreakerStore {
  /** Opens a breaker unless the scope already has an unexpired one. Returns whether it opened. Throws as `open` does. */
  openIfAbsent(breaker: NewBreaker, now: Date): Promise<boolean>;
  /** The breaker row of a scope, expired or not, or `null`. */
  get(scope: BudgetScope, scopeId: string): Promise<BreakerRecord | null>;
  /**
   * Takes the right to probe a breaker whose `nextProbeAt` has passed, moving
   * `nextProbeAt` to `leaseUntil` so no other worker probes meanwhile. Returns
   * the breaker, or `null` when no probe is due or another worker took it.
   */
  claimProbe(
    scope: BudgetScope,
    scopeId: string,
    now: Date,
    leaseUntil: Date,
  ): Promise<BreakerRecord | null>;
  /** Records a failed probe (counted in `detail.probeAttempts`) and schedules the next one. */
  probeFailed(scope: BudgetScope, scopeId: string, nextProbeAt: Date): Promise<void>;
}

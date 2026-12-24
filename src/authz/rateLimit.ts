/**
 * Command rate limits: a per-actor and a per-pull-request cap on commands
 * that passed authorization, so even an authorized account cannot queue
 * unbounded work. Counters live behind {@link CounterStore} (Postgres in
 * production) because no worker may keep state in memory between jobs.
 */

/** Durable counters in fixed windows. */
export interface CounterStore {
  /**
   * Adds one to the counter for `(key, windowStart)` and returns the new
   * count. Atomic across workers. `expiresAt` tells the store when the row
   * may be pruned.
   */
  increment(key: string, windowStart: Date, expiresAt: Date): Promise<number>;
  /** Deletes counters that expired before `now`, at most `limit` of them. @returns how many were removed. */
  prune(now: Date, limit: number): Promise<number>;
}

/** At most `max` commands per window of `windowMs`. */
export interface RateLimit {
  readonly max: number;
  readonly windowMs: number;
}

/** The two command limits. Both apply. */
export interface CommandRateLimits {
  readonly perActor: RateLimit;
  readonly perPr: RateLimit;
}

/** Defaults: ten commands an hour per account, thirty an hour per pull request. */
export const DEFAULT_COMMAND_RATE_LIMITS: CommandRateLimits = {
  perActor: { max: 10, windowMs: 3_600_000 },
  perPr: { max: 30, windowMs: 3_600_000 },
};

/** Who is commanding what. `actorKey` is the login already normalised by the caller's login rule. */
export interface RateSubject {
  readonly forgeId: string;
  readonly actorKey: string;
  readonly threadKey: string;
}

/** Whether a command fits the limits. A refusal says which limit and when its window ends. */
export type RateDecision =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly reason: "rate-limited" | "rate-unreadable";
      readonly scope: "actor" | "pr";
      /** When the exhausted window ends; null when the limit could not be evaluated. */
      readonly retryAt: Date | null;
    };

/** The fixed window containing `now`, or null when the limit is not a usable number. Pure. */
export function rateWindow(now: Date, limit: RateLimit): { start: Date; end: Date } | null {
  const usable =
    Number.isSafeInteger(limit.max) &&
    limit.max >= 0 &&
    Number.isSafeInteger(limit.windowMs) &&
    limit.windowMs > 0 &&
    !Number.isNaN(now.getTime());
  if (!usable) return null;
  const start = Math.floor(now.getTime() / limit.windowMs) * limit.windowMs;
  return { start: new Date(start), end: new Date(start + limit.windowMs) };
}

async function spend(
  store: CounterStore,
  now: Date,
  key: string,
  limit: RateLimit,
  scope: "actor" | "pr",
): Promise<RateDecision> {
  const window = rateWindow(now, limit);
  if (window === null) return { allowed: false, reason: "rate-unreadable", scope, retryAt: null };
  if (limit.max === 0)
    return { allowed: false, reason: "rate-limited", scope, retryAt: window.end };
  let count: number;
  try {
    count = await store.increment(key, window.start, window.end);
  } catch {
    return { allowed: false, reason: "rate-unreadable", scope, retryAt: null };
  }
  if (!Number.isFinite(count) || count < 1) {
    return { allowed: false, reason: "rate-unreadable", scope, retryAt: null };
  }
  return count <= limit.max
    ? { allowed: true }
    : { allowed: false, reason: "rate-limited", scope, retryAt: window.end };
}

/**
 * Counts one authorized command against both limits and says whether it may
 * run. Call it only after the command passed authorization, so a refused
 * outsider can never use up a pull request's allowance.
 *
 * Invariants: a counter that cannot be read or a limit that is not a usable
 * number refuses the command (fail closed); the per-actor limit is checked
 * first, and a command it refuses does not count against the pull request.
 */
export async function checkCommandRate(
  store: CounterStore,
  now: Date,
  subject: RateSubject,
  limits: CommandRateLimits,
): Promise<RateDecision> {
  const actorKey = `actor:${subject.forgeId}:${subject.actorKey}`;
  const byActor = await spend(store, now, actorKey, limits.perActor, "actor");
  if (!byActor.allowed) return byActor;
  return spend(store, now, `pr:${subject.threadKey}`, limits.perPr, "pr");
}

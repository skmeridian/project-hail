/**
 * Command rate limits: a per-account and a per-pull-request cap on commands
 * that passed authorization, so even an authorized account cannot queue
 * unbounded work. Each accepted command is one durable spend record keyed by
 * the comment it came from; the limits are counts of those records in a
 * sliding window. Records live behind {@link CommandSpendStore} (Postgres in
 * production) because no worker may keep state in memory between jobs.
 */

/** At most `max` commands in any span of `windowMs`. */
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

/** One command about to be counted. */
export interface RateSubject {
  readonly forgeId: string;
  /** The forge's stable account id, never the login: a rename must not reset the count. */
  readonly accountId: string;
  readonly threadKey: string;
  /** The forge's id of the comment that carries the command. */
  readonly commentId: string;
  /** The action the command asks for; one comment may carry more than one. */
  readonly action: string;
}

/** Whether a command fits the limits. A refusal says which limit and when a slot frees up. */
export type RateDecision =
  | {
      readonly allowed: true;
      /** True when this command was already counted (a redelivered event); nothing was spent again. */
      readonly replay: boolean;
    }
  | {
      readonly allowed: false;
      readonly reason: "rate-limited" | "rate-unreadable";
      readonly scope: "actor" | "pr";
      /** When the oldest counted command leaves the window; null when the limit could not be evaluated. */
      readonly retryAt: Date | null;
    };

/** What the store knows at the moment of a spend, read under the store's lock. */
export interface SpendFacts {
  /** A record with this spend id already exists. */
  readonly alreadySpent: boolean;
  /** Times of this account's counted commands inside the per-actor window. */
  readonly actorTimes: readonly Date[];
  /** Times of this pull request's counted commands inside the per-PR window. */
  readonly prTimes: readonly Date[];
}

/** One attempt to count a command. */
export interface SpendRequest {
  readonly spendId: string;
  readonly actorKey: string;
  readonly prKey: string;
  readonly at: Date;
  readonly limits: CommandRateLimits;
}

/** Durable spend records. */
export interface CommandSpendStore {
  /**
   * Atomically, across all workers: reads the {@link SpendFacts} for the
   * request, applies {@link decideSpend}, and writes one record only when
   * the decision is a fresh allow. A refusal writes nothing.
   */
  spend(request: SpendRequest): Promise<RateDecision>;
  /** Deletes records older than `before`, at most `limit` of them. @returns how many were removed. */
  prune(before: Date, limit: number): Promise<number>;
}

function usable(limit: RateLimit): boolean {
  return (
    Number.isSafeInteger(limit.max) &&
    limit.max >= 0 &&
    Number.isSafeInteger(limit.windowMs) &&
    limit.windowMs > 0
  );
}

/** The start of the sliding window ending at `at`, or null when the limit is not a usable number. Pure. */
export function windowStart(at: Date, limit: RateLimit): Date | null {
  if (!usable(limit) || Number.isNaN(at.getTime())) return null;
  return new Date(at.getTime() - limit.windowMs);
}

function check(
  scope: "actor" | "pr",
  times: readonly Date[],
  limit: RateLimit,
  at: Date,
): RateDecision | null {
  const since = windowStart(at, limit);
  if (since === null) return { allowed: false, reason: "rate-unreadable", scope, retryAt: null };
  const inWindow = times
    .map((time) => time.getTime())
    .filter((time) => time > since.getTime())
    .sort((a, b) => a - b);
  if (inWindow.length < limit.max) return null;
  // The slot that frees first is the one whose departure brings the count under the limit.
  const frees = inWindow[inWindow.length - limit.max];
  const retryAt = new Date((frees ?? at.getTime()) + limit.windowMs);
  return { allowed: false, reason: "rate-limited", scope, retryAt };
}

/**
 * The spend decision. Pure; every store applies exactly this.
 *
 * Invariants: a command already counted is allowed again for free, so a
 * redelivered event never spends twice; both limits are checked before
 * anything is written, so a command one limit refuses is charged to neither;
 * the window slides, so no span of `windowMs` ever holds more than `max`
 * commands; a limit that is not a usable number refuses.
 */
export function decideSpend(request: SpendRequest, facts: SpendFacts): RateDecision {
  if (facts.alreadySpent) return { allowed: true, replay: true };
  return (
    check("actor", facts.actorTimes, request.limits.perActor, request.at) ??
    check("pr", facts.prTimes, request.limits.perPr, request.at) ?? { allowed: true, replay: false }
  );
}

/**
 * Counts one authorized command against both limits and says whether it may
 * run. Call it only after the command passed authorization, so a refused
 * outsider can never use up a pull request's allowance.
 *
 * Invariants: a store that cannot be read, or a subject with no account id
 * or comment id, refuses the command (fail closed); see {@link decideSpend}
 * for the rest.
 */
export async function checkCommandRate(
  store: CommandSpendStore,
  now: Date,
  subject: RateSubject,
  limits: CommandRateLimits,
): Promise<RateDecision> {
  const unreadable: RateDecision = {
    allowed: false,
    reason: "rate-unreadable",
    scope: "actor",
    retryAt: null,
  };
  if (subject.accountId === "" || subject.commentId === "") return unreadable;
  const pr = `${subject.forgeId}\n${subject.threadKey}`;
  try {
    return await store.spend({
      spendId: `${pr}\n${subject.commentId}\n${subject.action}`,
      actorKey: `${subject.forgeId}\n${subject.accountId}`,
      prKey: pr,
      at: now,
      limits,
    });
  } catch {
    return unreadable;
  }
}

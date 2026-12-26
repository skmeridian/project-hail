import type { RateBudget } from "./types.js";

/** Response headers with lower-case names. */
export type ResponseHeaders = Readonly<Record<string, string>>;

/** A rate limit read from a response: which kind, and the earliest time to try again. */
export interface RateLimitSignal {
  readonly scope: "primary" | "secondary";
  readonly resetAt: Date;
  /** The bucket the limit applies to, when the forge names one. */
  readonly bucket?: string;
}

/**
 * How one forge reports its request budget. The transport asks the policy,
 * so no header name is hard-coded outside an adapter's policy.
 */
export interface RatePolicy {
  /** The budget stated by a response, or null when the response states none. */
  budgetOf(headers: ResponseHeaders, now: Date): RateBudget | null;
  /**
   * Decides whether an error response is a rate limit. A rate limit is
   * "not now", so a false negative here would turn a wait into a failure.
   */
  limitOf(
    status: number,
    headers: ResponseHeaders,
    body: string,
    now: Date,
  ): RateLimitSignal | null;
}

/** The header names of a {@link headerRatePolicy}. */
export interface RateHeaderNames {
  readonly limit: string;
  readonly remaining: string;
  /** Holds the reset time as epoch seconds. */
  readonly reset: string;
  /** Names the bucket; optional because not every forge has one. */
  readonly resource?: string;
  /** Holds a wait in seconds. */
  readonly retryAfter: string;
}

/** The `x-ratelimit-*` family, used by several forges. */
export const X_RATELIMIT_HEADERS: RateHeaderNames = {
  limit: "x-ratelimit-limit",
  remaining: "x-ratelimit-remaining",
  reset: "x-ratelimit-reset",
  resource: "x-ratelimit-resource",
  retryAfter: "retry-after",
};

/** The bucket name used when a forge does not name one. */
export const DEFAULT_BUCKET = "core";

/** How long to stay away when a forge signals a limit but states no time. */
export const UNSTATED_LIMIT_WAIT_MS = 60_000;

/**
 * No pause lasts longer from now, whatever a code host, a proxy or a wrong
 * clock says. After it one request asks again, and a new refusal begins the
 * next pause. Longer than the hour in which GitHub counts requests.
 */
export const LONGEST_PAUSE_MS = 2 * 60 * 60_000;

/** The end of a pause that a forge stated, in epoch milliseconds: at most {@link LONGEST_PAUSE_MS} from now. */
export function pauseEnd(stated: number, now: Date): Date {
  const latest = now.getTime() + LONGEST_PAUSE_MS;
  // A time too large for a date comes back from it as NaN.
  return new Date(Number.isNaN(stated) ? latest : Math.min(stated, latest));
}

/**
 * A reset that a forge stated as epoch seconds, on this host's clock. The
 * forge's own `date` says how far the two clocks are apart.
 */
export function resetOnOwnClock(seconds: number, headers: ResponseHeaders, now: Date): Date {
  const forgeNow = Date.parse(headers["date"] ?? "");
  const ahead = Number.isNaN(forgeNow) ? 0 : now.getTime() - forgeNow;
  return pauseEnd(seconds * 1000 + ahead, now);
}

function wholeNumber(value: string | undefined): number | null {
  if (value === undefined || !/^\d+$/u.test(value.trim())) return null;
  return Number(value.trim());
}

/**
 * A rate policy driven by response headers, for forges that state the limit,
 * the remaining count and the reset time (epoch seconds) in headers and send
 * a wait in seconds on burst limits.
 *
 * A 403 or 429 is a rate limit when, in this order: it carries the wait
 * header (wait that long); the remaining count is zero (wait until the
 * reset); the status is 429, or the status is 403 and the body says "rate
 * limit" (the forge stated no time, so wait {@link UNSTATED_LIMIT_WAIT_MS}).
 * The body is consulted last and only because some forges identify a burst
 * limit by its message alone. Any other 403 is a permission error.
 */
export function headerRatePolicy(names: RateHeaderNames = X_RATELIMIT_HEADERS): RatePolicy {
  const bucketOf = (headers: ResponseHeaders): string =>
    (names.resource === undefined ? undefined : headers[names.resource]) ?? DEFAULT_BUCKET;
  return {
    budgetOf(headers, now) {
      const limit = wholeNumber(headers[names.limit]);
      const remaining = wholeNumber(headers[names.remaining]);
      const reset = wholeNumber(headers[names.reset]);
      if (limit === null || remaining === null || reset === null) return null;
      const resetAt = resetOnOwnClock(reset, headers, now);
      return { bucket: bucketOf(headers), limit, remaining, resetAt };
    },
    limitOf(status, headers, body, now) {
      if (status !== 403 && status !== 429) return null;
      const remaining = wholeNumber(headers[names.remaining]);
      const reset = wholeNumber(headers[names.reset]);
      const exhausted = remaining === 0;
      const retryAfter = wholeNumber(headers[names.retryAfter]);
      if (retryAfter !== null) {
        return {
          scope: exhausted ? "primary" : "secondary",
          resetAt: pauseEnd(now.getTime() + retryAfter * 1000, now),
          bucket: bucketOf(headers),
        };
      }
      if (exhausted && reset !== null) {
        const resetAt = resetOnOwnClock(reset, headers, now);
        return { scope: "primary", resetAt, bucket: bucketOf(headers) };
      }
      if (status === 429 || exhausted || /rate limit/iu.test(body)) {
        return {
          scope: exhausted ? "primary" : "secondary",
          resetAt: new Date(now.getTime() + UNSTATED_LIMIT_WAIT_MS),
          bucket: bucketOf(headers),
        };
      }
      return null;
    },
  };
}

/** What follows a secondary rate limit. Starting values from experience, not from a forge. */
export const AFTER_SECONDARY_LIMIT = {
  /** Shortest pause of all writes, whatever reset the forge stated. */
  pauseMs: 3 * 60_000,
  /** How long after the pause writes keep a wider gap, and how much wider it is. */
  slowMs: 10 * 60_000,
  slowFactor: 2,
} as const;

/** Whether a request changes something. Only a write can be held back while reads go on. */
export type RequestEffect = "read" | "write";

/** The key of a block that holds every request, and of one that holds writes only. No bucket has such a name. */
const EVERYTHING = "*";
const WRITES = "* writes";

/** How a tracker exchanges its pauses with other processes. Neither promise ever rejects. */
export interface PauseExchange {
  /** Takes note of a pause that this process met. `key` names what is paused. */
  met(key: string, signal: RateLimitSignal): void;
  /** Brings the tracker up to date when what it knows is no longer fresh. */
  refresh(): Promise<void>;
  /** Gives what was met to the others now. */
  share(): Promise<void>;
}

/**
 * Remembers the request budget a forge last stated, per bucket, and any
 * limit still in force. The transport consults it before sending, so a
 * process that was told "not now" does not keep knocking (forges ban clients
 * that do). It is a cache: losing it costs one refused request, nothing else.
 * With an exchange it also knows what other processes were refused.
 *
 * One tracker belongs to one budget of the forge, which is an account or an
 * installation and not a token: every transport that spends from it shares it.
 */
export class RateBudgetTracker {
  private readonly budgets = new Map<string, RateBudget>();
  private readonly blocks = new Map<string, RateLimitSignal>();
  /** When the last pause of writes ends or ended, in epoch milliseconds. */
  writesPausedUntil = -Infinity;

  constructor(private readonly exchange?: PauseExchange) {}

  /** Asks what other processes were refused. Never rejects. */
  async refresh(): Promise<void> {
    await this.exchange?.refresh();
  }

  /** Tells other processes what {@link block} recorded. Never rejects. */
  async share(): Promise<void> {
    await this.exchange?.share();
  }

  /** Records the budget stated by a response. */
  observe(budget: RateBudget | null): void {
    if (budget !== null) this.budgets.set(budget.bucket, budget);
  }

  /**
   * Records a limit the forge enforced on a request with this effect. A
   * secondary limit is about pace and counts for every bucket. One that
   * refused a write leaves reads free, so the read that finds out what became
   * of a write is still sent; one that refused a read stops everything.
   * Writes stay away for {@link AFTER_SECONDARY_LIMIT} at least, and nothing
   * for longer than {@link pauseEnd} allows.
   */
  block(stated: RateLimitSignal, effect: RequestEffect, now: Date): void {
    const signal = { ...stated, resetAt: pauseEnd(stated.resetAt.getTime(), now) };
    const meet = (key: string, met: RateLimitSignal): void => {
      if (this.learn(key, met)) this.exchange?.met(key, met);
    };
    if (signal.scope === "primary") {
      meet(signal.bucket ?? DEFAULT_BUCKET, signal);
      return;
    }
    if (effect === "read") meet(EVERYTHING, signal);
    const least = now.getTime() + AFTER_SECONDARY_LIMIT.pauseMs;
    meet(WRITES, { ...signal, resetAt: new Date(Math.max(signal.resetAt.getTime(), least)) });
  }

  /** Takes over a pause of what `key` names. False when a known one lasts as long. */
  learn(key: string, signal: RateLimitSignal): boolean {
    const until = signal.resetAt.getTime();
    if (key === WRITES) this.writesPausedUntil = Math.max(this.writesPausedUntil, until);
    const current = this.blocks.get(key);
    if (current !== undefined && current.resetAt.getTime() >= until) return false;
    this.blocks.set(key, signal);
    return true;
  }

  /**
   * The limit that forbids a request to `bucket` right now, or null when it
   * may be sent. A bucket whose last stated remaining count is zero is
   * blocked until its reset even if no request was refused yet.
   */
  blocked(bucket: string, now: Date, effect: RequestEffect): RateLimitSignal | null {
    for (const key of [EVERYTHING, ...(effect === "write" ? [WRITES] : []), bucket]) {
      const block = this.blocks.get(key);
      if (block === undefined) continue;
      if (block.resetAt.getTime() > now.getTime()) return block;
      this.blocks.delete(key);
    }
    const budget = this.budgets.get(bucket);
    if (budget !== undefined && budget.remaining <= 0) {
      if (budget.resetAt.getTime() > now.getTime()) {
        return { scope: "primary", resetAt: budget.resetAt, bucket };
      }
      this.budgets.delete(bucket);
    }
    return null;
  }

  /** The last stated budget of every bucket whose window has not ended. */
  snapshot(now: Date): RateBudget[] {
    return [...this.budgets.values()]
      .filter((budget) => budget.resetAt.getTime() > now.getTime())
      .sort((a, b) => a.bucket.localeCompare(b.bucket));
  }
}

import { RateLimited } from "../types.js";
import type { RateBudget } from "../types.js";

/** Response headers with lower-case names. */
export type Headers = Readonly<Record<string, string | undefined>>;

/** Wait applied when a throttled answer states no reset time. */
const DEFAULT_WAIT_MS = 60_000;

function wholeNumber(text: string | undefined): number | null {
  if (text === undefined || !/^\d+$/u.test(text.trim())) return null;
  const value = Number(text.trim());
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * The request budget GitLab reports on a response (`RateLimit-Limit`,
 * `RateLimit-Remaining`, `RateLimit-Reset` as a Unix time), or null when the
 * instance sent none. The headers describe only the most restrictive
 * request-level limit, so a remaining budget is a hint and never a promise.
 */
export function budgetFromHeaders(headers: Headers): RateBudget | null {
  const limit = wholeNumber(headers["ratelimit-limit"]);
  const remaining = wholeNumber(headers["ratelimit-remaining"]);
  const reset = wholeNumber(headers["ratelimit-reset"]);
  if (limit === null || remaining === null || reset === null) return null;
  return {
    bucket: headers["ratelimit-name"] ?? "api",
    limit,
    remaining,
    resetAt: new Date(reset * 1000),
  };
}

/**
 * Turns a throttled answer (HTTP 429) into `RateLimited` with the time to come
 * back: `Retry-After` seconds first, then `RateLimit-Reset`, then one minute.
 * A 429 that carries no quota headers comes from an application-level limit
 * (for example note creation) and is reported as `secondary`. Returns null for
 * any other status. A rate limit is "not now", never a failure.
 */
export function rateLimitFromResponse(
  status: number,
  headers: Headers,
  now: Date,
): RateLimited | null {
  if (status !== 429) return null;
  const retryAfter = wholeNumber(headers["retry-after"]);
  const reset = wholeNumber(headers["ratelimit-reset"]);
  const resetAt =
    retryAfter !== null
      ? new Date(now.getTime() + retryAfter * 1000)
      : reset !== null
        ? new Date(reset * 1000)
        : new Date(now.getTime() + DEFAULT_WAIT_MS);
  const scope = headers["ratelimit-limit"] === undefined ? "secondary" : "primary";
  return new RateLimited(`GitLab rate limit (${scope})`, scope, resetAt);
}

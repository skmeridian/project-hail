import { HostError, RateLimited } from "../types.js";
import type { RateBudget } from "../types.js";

/** Lower-cased response headers. */
export type ResponseHeaders = Readonly<Record<string, string | undefined>>;

/** Used when a blocked response names no wait at all. */
const DEFAULT_BLOCK_MS = 60_000;

function numberHeader(headers: ResponseHeaders, name: string): number | null {
  const raw = headers[name];
  if (raw === undefined || raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * When a rate-limited request may be retried: the later of `Retry-After`
 * (seconds from now) and `X-RateLimit-Reset` (Unix epoch seconds). A rate
 * limit is "not now", so the answer is always a time, never a refusal.
 */
export function rateLimitResetAt(headers: ResponseHeaders, now: Date): Date {
  const retryAfter = numberHeader(headers, "retry-after");
  const reset = numberHeader(headers, "x-ratelimit-reset");
  const candidates: number[] = [];
  if (retryAfter !== null && retryAfter >= 0) candidates.push(now.getTime() + retryAfter * 1000);
  if (reset !== null && reset * 1000 > now.getTime()) candidates.push(reset * 1000);
  return new Date(
    candidates.length === 0 ? now.getTime() + DEFAULT_BLOCK_MS : Math.max(...candidates),
  );
}

/**
 * The service's throughput budget as reported on a response, or null when the
 * response carries no `X-RateLimit-*` headers. The unit is the service's
 * abstract throughput unit, not a request count.
 */
export function rateBudgetFromHeaders(headers: ResponseHeaders, now: Date): RateBudget | null {
  const remaining = numberHeader(headers, "x-ratelimit-remaining");
  const limit = numberHeader(headers, "x-ratelimit-limit");
  if (remaining === null || limit === null) return null;
  return {
    bucket: headers["x-ratelimit-resource"] ?? "azure-devops",
    remaining,
    limit,
    resetAt: rateLimitResetAt(headers, now),
  };
}

/**
 * Classifies an Azure DevOps error response. The transport calls this for
 * every non-success status, so callers branch on `HostError.kind` and never on
 * message text. The message names the status only; the body is untrusted and
 * is not copied into it.
 *
 * - 429 is `RateLimited` with the reset time from the headers.
 * - 401 and 403 are `forbidden`; 404 is `not_found`; 409 and 412 are `conflict`.
 * - 400 and other 4xx are `validation`; 5xx is `transient`.
 */
export function hostErrorFromResponse(
  status: number,
  headers: ResponseHeaders,
  now: Date,
): HostError {
  const label = `Azure DevOps answered HTTP ${String(status)}`;
  if (status === 429) {
    return new RateLimited(label, "primary", rateLimitResetAt(headers, now));
  }
  if (status === 401 || status === 403) return new HostError("forbidden", label, status);
  if (status === 404) return new HostError("not_found", label, status);
  if (status === 409 || status === 412) return new HostError("conflict", label, status);
  if (status >= 500) return new HostError("transient", label, status);
  return new HostError("validation", label, status);
}

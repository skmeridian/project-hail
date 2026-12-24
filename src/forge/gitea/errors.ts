import { HostError, RateLimited } from "../types.js";
import type { HostErrorKind } from "../types.js";

/** Wait applied to a 429 that names no retry time. */
export const DEFAULT_RETRY_SECONDS = 60;

/**
 * When a 429 may be retried: `Retry-After` as seconds or as an HTTP date,
 * otherwise a fixed wait. Never earlier than `now`.
 */
export function retryTime(retryAfter: string | undefined, now: Date): Date {
  const fallback = new Date(now.getTime() + DEFAULT_RETRY_SECONDS * 1000);
  if (retryAfter === undefined) return fallback;
  const trimmed = retryAfter.trim();
  if (/^[0-9]+$/u.test(trimmed)) return new Date(now.getTime() + Number(trimmed) * 1000);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return fallback;
  return new Date(Math.max(date, now.getTime()));
}

/** The error kind for an HTTP status of the Gitea and Forgejo API, or null for a success. */
export function kindForStatus(status: number): HostErrorKind | null {
  if (status < 400) return null;
  if (status === 401 || status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  // Forgejo answers 423 for an archived repository and 413 when a quota is exceeded.
  if (status === 423 || status === 413) return "forbidden";
  if (status === 429) return "rate_limited";
  if (status === 408 || status >= 500) return "transient";
  return "validation";
}

/**
 * The typed error for a failed response, or null when the status is a
 * success. Neither product documents a request quota, so a 429 can only come
 * from a proxy or a burst limit in front of the instance: it is reported as a
 * `secondary` limit, which still means "not now" and never "no".
 *
 * `message` is the `message` field of the documented error body; it is
 * forge-written text and is only ever shown, never interpreted.
 */
export function giteaErrorFor(
  status: number,
  headers: Readonly<Record<string, string>>,
  message: string | undefined,
  now: Date,
): HostError | null {
  const kind = kindForStatus(status);
  if (kind === null) return null;
  const detail = message === undefined || message === "" ? "" : `: ${message.slice(0, 300)}`;
  const summary = `the forge answered ${String(status)}${detail}`;
  if (kind === "rate_limited") {
    return new RateLimited(summary, "secondary", retryTime(headers["retry-after"], now));
  }
  return new HostError(kind, summary, status);
}

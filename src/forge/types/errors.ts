import type { ClassifiedError, RetryClass } from "../../core/types.js";

/**
 * Why a forge call failed. Callers branch on this, never on message text.
 *
 * - `not_found`: missing, or hidden by lack of access (forges often answer the same for both).
 * - `conflict`: a content conflict.
 * - `head_moved`: the expected-head guard refused (a head mismatch); the decision was made on a stale commit.
 *   Not a failure: nothing was written, and the job is planned again from a fresh read (`replan`).
 * - `not_mergeable`: the forge refused the merge for a policy reason.
 * - `protected_branch`: branch protection refused a push, an update or a delete. Never retried; a human decides.
 * - `forbidden`: the credential lacks permission.
 * - `validation`: the forge rejected the request as malformed.
 * - `rate_limited`: "not now"; see {@link RateLimited}.
 * - `transient`: a 5xx, a network failure or a cut-off body; safe to retry.
 * - `truncated`: a list could not be read whole. A partial list is never returned.
 * - `unsupported`: this forge does not offer the capability.
 */
export type HostErrorKind =
  | "not_found"
  | "conflict"
  | "head_moved"
  | "not_mergeable"
  | "protected_branch"
  | "forbidden"
  | "validation"
  | "rate_limited"
  | "transient"
  | "truncated"
  | "unsupported";

/**
 * The error every forge read and write throws. Reads throw rather than return
 * a guess, so a caller that does not handle the error fails closed.
 */
export class HostError extends Error implements ClassifiedError {
  readonly kind: HostErrorKind;
  /** HTTP status, when the failure came from a response. */
  readonly status?: number;
  constructor(kind: HostErrorKind, message: string, status?: number, options?: ErrorOptions) {
    super(message, options);
    this.name = "HostError";
    this.kind = kind;
    if (status !== undefined) this.status = status;
  }
  /**
   * `transient` retries with backoff, `rate_limited` waits for the reset,
   * `head_moved` plans again at the new head, everything else is final.
   */
  get retryClass(): RetryClass {
    if (this.kind === "transient") return "transient";
    if (this.kind === "rate_limited") return "rate-limited";
    if (this.kind === "head_moved") return "replan";
    return "fatal";
  }
}

/**
 * A rate limit. It means "not now", never "no": it carries the reset time,
 * propagates through every fail-soft path, and the job is re-queued past
 * `resetAt` without spending an attempt.
 */
export class RateLimited extends HostError {
  /** `primary` is the documented quota; `secondary` is an abuse or burst limit. */
  readonly scope: "primary" | "secondary";
  readonly resetAt: Date;
  constructor(
    message: string,
    scope: "primary" | "secondary",
    resetAt: Date,
    options?: ErrorOptions,
  ) {
    super("rate_limited", message, 429, options);
    this.name = "RateLimited";
    this.scope = scope;
    this.resetAt = resetAt;
  }
  get retryAt(): Date {
    return this.resetAt;
  }
}

/** True for a {@link HostError} of the given kind. */
export function isHostError(err: unknown, kind?: HostErrorKind): err is HostError {
  return err instanceof HostError && (kind === undefined || err.kind === kind);
}

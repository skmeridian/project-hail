import { RateLimitedError, TransientError } from "../../core/types.js";
import type { PrRef } from "../../forge/types.js";
import type { ConsentDecision } from "../consent/index.js";

import type { HandlerDeps } from "./deps.js";

/**
 * Reads consent fresh and returns the decision only when it could be read.
 *
 * Invariant: fail closed without stranding. An unreadable answer is never
 * "granted" and never "withdrawn": the caller does nothing and the job is
 * retried (after the reset time when the forge stated one).
 *
 * @throws {RateLimitedError | TransientError} when consent could not be read.
 */
export async function readConsentOrRetry(deps: HandlerDeps, pr: PrRef): Promise<ConsentDecision> {
  const consent = await deps.readConsent(pr);
  if (consent.reason === "rate-limited" && consent.retryAt !== undefined) {
    throw new RateLimitedError("consent could not be read: rate limited", consent.retryAt);
  }
  if (consent.reason === "unreadable" || consent.reason === "rate-limited") {
    throw new TransientError(`consent could not be read (${consent.detail ?? "unreadable"})`);
  }
  return consent;
}

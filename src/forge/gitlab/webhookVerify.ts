import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import type { WebhookHeaders } from "../types.js";
import type { GitLabWebhookConfig } from "./config.js";

/** Default allowed distance between a signed request's timestamp and now. */
const DEFAULT_TOLERANCE_SECONDS = 300;

/**
 * Constant-time equality of two secrets of any length. Both are hashed
 * first, so the comparison takes the same time whatever the lengths are and
 * `timingSafeEqual` never sees buffers of different size.
 */
export function secretsEqual(a: string | Uint8Array, b: string | Uint8Array): boolean {
  const digest = (value: string | Uint8Array): Buffer =>
    createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

/** True when the `X-Gitlab-Token` header equals the configured secret token. An empty secret never matches. */
export function verifySecretToken(headers: WebhookHeaders, secretToken: string): boolean {
  const presented = headers["x-gitlab-token"];
  if (secretToken === "" || presented === undefined || presented === "") return false;
  return secretsEqual(presented, secretToken);
}

/**
 * True when the `webhook-signature` header carries a valid `v1` signature:
 * HMAC-SHA256, keyed with the base64-decoded signing token (after its
 * `whsec_` prefix), over `<webhook-id>.<webhook-timestamp>.<raw body>`, and
 * the timestamp is within the tolerance of `now`. The header may hold several
 * space-separated signatures; one valid one is enough. The body is used as
 * raw bytes and is never parsed here.
 */
export function verifySignature(
  rawBody: Uint8Array,
  headers: WebhookHeaders,
  signingToken: string,
  now: Date,
  toleranceSeconds = DEFAULT_TOLERANCE_SECONDS,
): boolean {
  const id = headers["webhook-id"];
  const timestamp = headers["webhook-timestamp"];
  const signatures = headers["webhook-signature"];
  if (id === undefined || id === "" || timestamp === undefined || signatures === undefined) {
    return false;
  }
  if (!/^\d{1,12}$/u.test(timestamp)) return false;
  if (Math.abs(now.getTime() / 1000 - Number(timestamp)) > toleranceSeconds) return false;
  const encoded = signingToken.startsWith("whsec_") ? signingToken.slice(6) : signingToken;
  const key = Buffer.from(encoded, "base64");
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key).update(`${id}.${timestamp}.`).update(rawBody).digest();
  let valid = false;
  for (const candidate of signatures.split(/\s+/u)) {
    if (!candidate.startsWith("v1,")) continue;
    // No early exit: every candidate is compared.
    if (secretsEqual(Buffer.from(candidate.slice(3), "base64"), expected)) valid = true;
  }
  return valid;
}

/**
 * Authenticates a webhook request over its raw bytes. Every configured
 * mechanism must pass; with nothing configured, nothing is accepted. Never
 * throws: any surprise is a refusal.
 */
export function verifyGitLabWebhook(
  rawBody: Uint8Array,
  headers: WebhookHeaders,
  config: GitLabWebhookConfig,
  now: Date,
): boolean {
  try {
    const { secretToken, signingToken } = config;
    if (secretToken === undefined && signingToken === undefined) return false;
    if (secretToken !== undefined && !verifySecretToken(headers, secretToken)) return false;
    if (signingToken === undefined) return true;
    return verifySignature(rawBody, headers, signingToken, now, config.toleranceSeconds);
  } catch {
    return false;
  }
}

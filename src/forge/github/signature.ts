import { createHmac, timingSafeEqual } from "node:crypto";

/** The header GitHub puts the HMAC-SHA256 signature in (lower-case, as Node reports it). */
export const SIGNATURE_HEADER = "x-hub-signature-256";

const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/iu;

/**
 * Verifies a GitHub webhook signature over the exact bytes that arrived.
 *
 * GitHub sends `X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the body>`,
 * keyed with the webhook secret. This function:
 *
 * - works on the raw body, so nothing is parsed before authenticity is known;
 * - compares digests with `timingSafeEqual`, never `===`;
 * - checks every configured secret without an early exit, so a secret can be
 *   rotated (old and new accepted together) without leaking which one matched;
 * - returns false, never throws, for a missing or malformed header and for an
 *   empty secret list. The legacy SHA-1 header is not accepted.
 */
export function verifyGitHubSignature(
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
  secrets: readonly string[],
): boolean {
  if (signatureHeader === undefined) return false;
  const match = SIGNATURE_RE.exec(signatureHeader.trim());
  const hex = match?.[1];
  if (hex === undefined) return false;
  const presented = Buffer.from(hex, "hex");
  let ok = false;
  for (const secret of secrets) {
    if (secret === "") continue;
    const expected = createHmac("sha256", secret).update(rawBody).digest();
    // Both buffers are 32 bytes, so timingSafeEqual cannot throw on length.
    if (timingSafeEqual(expected, presented)) ok = true;
  }
  return ok;
}

/**
 * Computes the header value GitHub would send for `rawBody` under `secret`.
 * Used by tests and by operators replaying a delivery by hand; the receiving
 * side always goes through {@link verifyGitHubSignature}.
 */
export function signGitHubBody(rawBody: Uint8Array, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

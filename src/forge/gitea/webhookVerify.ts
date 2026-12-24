import { createHmac, timingSafeEqual } from "node:crypto";

import type { WebhookHeaders } from "../types.js";

/**
 * Signature headers, in the order they are consulted. The first two carry the
 * bare lower-case hex digest (Gitea and Forgejo spell the same value under
 * their own names); the third is the prefixed form Gitea also documents.
 */
const SIGNATURE_HEADERS: readonly { readonly name: string; readonly prefix: string }[] = [
  { name: "x-gitea-signature", prefix: "" },
  { name: "x-forgejo-signature", prefix: "" },
  { name: "x-hub-signature-256", prefix: "sha256=" },
];

const HEX_DIGEST = /^[0-9a-f]{64}$/u;

function digestsMatch(expectedHex: string, presentedHex: string): boolean {
  // Both are 64 hex characters here, so the buffers have equal length and
  // `timingSafeEqual` cannot throw.
  return timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(presentedHex, "hex"));
}

/**
 * True only when the request carries a valid HMAC-SHA256 of the raw body
 * under one of the configured secrets.
 *
 * The digest is computed over the bytes exactly as received, before anything
 * parses them, and compared in constant time. Every signature header present
 * must be valid, so a forged header cannot hide behind a genuine one. With no
 * secret configured nothing verifies: an unsigned webhook is never trusted.
 * Never throws.
 */
export function verifyGiteaSignature(
  rawBody: Uint8Array,
  headers: WebhookHeaders,
  secrets: readonly string[],
): boolean {
  try {
    const usable = secrets.filter((secret) => secret !== "");
    if (usable.length === 0) return false;

    const presented: string[] = [];
    for (const { name, prefix } of SIGNATURE_HEADERS) {
      const value = headers[name];
      if (value === undefined) continue;
      const trimmed = value.trim();
      if (!trimmed.startsWith(prefix)) return false;
      const hex = trimmed.slice(prefix.length).toLowerCase();
      if (!HEX_DIGEST.test(hex)) return false;
      presented.push(hex);
    }
    if (presented.length === 0) return false;

    // Every secret is tried for every header without an early exit, so timing
    // does not reveal which secret (if any) matched.
    let matchedSecret = false;
    for (const secret of usable) {
      const expected = createHmac("sha256", secret).update(rawBody).digest("hex");
      let all = true;
      for (const hex of presented) {
        if (!digestsMatch(expected, hex)) all = false;
      }
      if (all) matchedSecret = true;
    }
    return matchedSecret;
  } catch {
    return false;
  }
}

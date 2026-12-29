import { createHmac, timingSafeEqual } from "node:crypto";

const SIGNATURE_SHAPE = /^[0-9a-f]{64}$/u;
const TIME_SHAPE = /^(0|[1-9]\d{0,11})$/u;
const MAX_SKEW_SECONDS = 300;
/** Header carrying the signed Unix time. */
export const HAIL_TIME_HEADER = "x-hail-time";
/** Header carrying the HMAC of the exact request bytes. */
export const HAIL_SIGNATURE_HEADER = "x-hail-signature";

export function signBody(
  secret: string,
  sentAt: Date,
  body: Uint8Array,
): { readonly time: string; readonly signature: string } {
  if (secret.length < 32) throw new RangeError("Secret must be at least 32 characters");
  const seconds = Math.floor(sentAt.getTime() / 1000);
  if (!Number.isSafeInteger(seconds) || seconds < 0) throw new RangeError("Invalid sentAt");
  const time = String(seconds);
  const signature = createHmac("sha256", secret).update(`v1.${time}.`).update(body).digest("hex");
  return { time, signature };
}

export function verifyBody(
  secrets: readonly string[],
  headers: { readonly time: string; readonly signature: string },
  body: Uint8Array,
  now: Date,
): "good" | "bad" {
  if (secrets.length < 1 || secrets.length > 2 || secrets.some((secret) => secret.length < 32)) {
    return "bad";
  }
  if (!TIME_SHAPE.test(headers.time) || !SIGNATURE_SHAPE.test(headers.signature)) return "bad";
  const sent = Number(headers.time);
  const current = Math.floor(now.getTime() / 1000);
  if (!Number.isSafeInteger(current) || Math.abs(current - sent) > MAX_SKEW_SECONDS) return "bad";
  const presented = Buffer.from(headers.signature, "hex");
  let valid = false;
  for (const secret of secrets) {
    const expected = createHmac("sha256", secret)
      .update(`v1.${headers.time}.`)
      .update(body)
      .digest();
    valid = timingSafeEqual(expected, presented) || valid;
  }
  return valid ? "good" : "bad";
}

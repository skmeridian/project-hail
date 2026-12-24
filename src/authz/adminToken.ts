import { createHash, timingSafeEqual } from "node:crypto";

/** The shortest admin token accepted. A shorter configured token disables the admin API instead of weakening it. */
export const ADMIN_TOKEN_MIN_LENGTH = 32;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Checks the `Authorization` header of an admin API request against the
 * configured token.
 *
 * Invariants: the comparison is constant-time (both sides are hashed to the
 * same length first, so neither the content nor the length of the expected
 * token leaks through timing); with no token configured, or one shorter than
 * {@link ADMIN_TOKEN_MIN_LENGTH}, every request is refused, so the admin API
 * is off unless a real token was set; only the `Bearer` scheme is accepted.
 * The token is never logged or returned.
 *
 * @param authorization The raw header value, or undefined when absent.
 * @param expectedToken The token revealed from the secret resolver at this point of use, or null when unset.
 */
export function checkAdminBearer(
  authorization: string | undefined,
  expectedToken: string | null,
): boolean {
  const match = /^Bearer ([^\s]+)$/iu.exec(authorization ?? "");
  const presented = match?.[1] ?? "";
  const configured = expectedToken !== null && expectedToken.length >= ADMIN_TOKEN_MIN_LENGTH;
  // Always compare, so a missing header or token takes as long as a wrong one.
  const equal = timingSafeEqual(digest(presented), digest(configured ? expectedToken : ""));
  return equal && configured && presented !== "";
}

/**
 * True when `host` is a loopback address or name. The admin API binds to
 * loopback unless the operator explicitly chooses otherwise; this is the
 * check behind that default.
 */
export function isLoopbackHost(host: string): boolean {
  const value = host.trim().toLowerCase();
  if (value === "localhost" || value === "::1" || value === "[::1]") return true;
  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/u.exec(value);
  if (octets === null) return false;
  return octets[1] === "127" && octets.slice(1).every((part) => Number(part) <= 255);
}

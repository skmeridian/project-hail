/**
 * Pure helpers shared by the serverless wrappers. No IO.
 */
import type { WebhookResponse } from "../webhook/types.js";
import type { WrapperOptions } from "./types.js";
import { DEFAULT_MAX_BODY_BYTES } from "./types.js";

/**
 * Removes a platform path prefix.
 *
 * Invariant: only a whole leading segment sequence is removed (`/api` matches
 * `/api` and `/api/x`, never `/apix`), and the result always starts with `/`,
 * so a prefix can never be used to smuggle a different route to the handler.
 */
export function stripPathPrefix(path: string, prefix: string | undefined): string {
  if (prefix === undefined) return path;
  const trimmed = prefix.replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return path;
  const lead = `/${trimmed}`;
  if (path === lead) return "/";
  if (path.startsWith(`${lead}/`)) return path.slice(lead.length);
  return path;
}

/**
 * Copies header pairs into a plain record with lower-case names.
 *
 * Invariant: the handler looks headers up by lower-case name on every
 * platform, so a signature header is found whatever casing the platform used.
 * Entries whose value is not a string are dropped. When two names differ only
 * by case their values are joined with `", "`, as HTTP allows.
 */
export function lowerCaseHeaders(
  pairs: Iterable<readonly [string, unknown]>,
): Record<string, string> {
  // A null-prototype object: a header named `__proto__` is stored as data.
  const out = Object.create(null) as Record<string, string>;
  for (const [name, value] of pairs) {
    if (typeof value !== "string") continue;
    const key = name.toLowerCase();
    const existing = out[key];
    out[key] = existing === undefined ? value : `${existing}, ${value}`;
  }
  return out;
}

/**
 * Builds a small plain-text response produced by a wrapper itself.
 *
 * Invariant: wrapper-made responses carry a fixed message only: no stack
 * trace, no error text, no request content.
 */
export function plainResponse(status: number, message: string): WebhookResponse {
  return {
    status,
    headers: { "content-type": "text/plain; charset=utf-8" },
    body: `${message}\n`,
  };
}

/**
 * Resolves the body cap from the options.
 *
 * Invariant: an absent, non-finite or negative cap falls back to the default
 * rather than disabling the limit.
 */
export function resolveMaxBodyBytes(options: WrapperOptions): number {
  const value = options.maxBodyBytes;
  if (value === undefined || !Number.isFinite(value) || value < 0) return DEFAULT_MAX_BODY_BYTES;
  return Math.floor(value);
}

/**
 * Checks a handler response before it is mapped to a platform shape.
 *
 * Invariant: a response with an impossible status code is replaced by a 500,
 * so a platform never receives a value it would silently reinterpret.
 */
export function checkedResponse(response: WebhookResponse): WebhookResponse {
  const { status } = response;
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    return plainResponse(500, "internal error");
  }
  return response;
}

/**
 * Reports an error to the optional sink without letting the sink break the response.
 *
 * Invariant: a failing error sink never turns an answered request into a crash.
 */
export function report(options: WrapperOptions, error: unknown): void {
  try {
    options.onError?.(error);
  } catch {
    // The sink is best effort; the HTTP response is what matters here.
  }
}

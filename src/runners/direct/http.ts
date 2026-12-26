import type { JsonObject } from "../../core/types.js";
import { looksLikeSecret } from "../../util/redact.js";
import {
  isAbort,
  parseRetryAfter,
  ProviderApiError,
  ProviderConnectionError,
  ProviderProtocolError,
  readErrorBody,
  systemErrorCode,
} from "./errors.js";
import type { ProviderIo, ProviderKind, ProviderOptions } from "./types.js";

/** Most of an error body that is read. A provider can echo a large request back. */
const MAX_ERROR_BODY_CHARS = 4000;

/** Default bound on one reply's text. A runaway generation is cut off instead of filling memory. */
export const DEFAULT_MAX_REPLY_CHARS = 2_000_000;

/**
 * Joins an API root and a path without doubling or dropping a slash, so a
 * configured `http://host/v1/` and `http://host/v1` behave the same.
 */
export function joinUrl(baseUrl: string, path: string): string {
  return `${baseUrl.replace(/\/+$/u, "")}/${path.replace(/^\/+/u, "")}`;
}

/**
 * The only request headers a direct agent may set or hand to a host's model
 * client, in lowercase. A list of what is allowed, because nobody can list
 * every name a credential or a routing header may have. Another harmless
 * header is a change to this list, not a setting.
 */
export const PROTOCOL_HEADERS: readonly string[] = [
  "accept",
  "anthropic-beta",
  "anthropic-version",
  "content-type",
];

/** The configured headers by lowercase name, so that a client's own value replaces one in any letter case. */
export function configuredHeaders(options: ProviderOptions): Record<string, string> {
  return Object.fromEntries(
    Object.entries(options.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]),
  );
}

/**
 * Validates the settings both clients share, at construction, so a bad
 * configuration fails at start-up instead of on the first job. Only
 * {@link PROTOCOL_HEADERS} may be set, and none with a value that looks like
 * a credential: keys reach the provider only through the named environment
 * variable.
 */
export function checkProviderOptions(options: ProviderOptions): void {
  let url: URL;
  try {
    url = new URL(options.baseUrl);
  } catch {
    throw new Error("direct runner: baseUrl is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("direct runner: baseUrl must use http or https");
  }
  if (url.username !== "" || url.password !== "") {
    throw new Error("direct runner: baseUrl must not contain credentials");
  }
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (!PROTOCOL_HEADERS.includes(name.toLowerCase())) {
      throw new Error(
        `direct runner: header ${name} may not be set. Allowed are ${PROTOCOL_HEADERS.join(", ")}; ` +
          "a key is given only through auth.api_key_env",
      );
    }
    if (looksLikeSecret(value)) {
      throw new Error(`direct runner: header ${name} must not carry a credential`);
    }
  }
}

/** True when the URL points at this machine. Used as the default for a runner's `local` flag. */
export function isLoopbackUrl(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127\./u.test(host);
}

/** One HTTP exchange with a provider. */
export interface ProviderCall {
  readonly provider: ProviderKind;
  readonly method: "GET" | "POST";
  readonly url: string;
  /** Complete headers, credential included. Never logged and never put in an error. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: JsonObject;
}

/**
 * Performs one request and returns the response only when it is 2xx.
 *
 * Every failure becomes a typed error: no response at all is a
 * `ProviderConnectionError`, an error status is a `ProviderApiError` carrying
 * the provider's type, code and stated retry time. An abort is rethrown
 * untouched so the host sees its own cancellation.
 */
export async function callProvider(
  call: ProviderCall,
  io: Pick<ProviderIo, "fetch" | "signal" | "now">,
): Promise<Response> {
  let response: Response;
  try {
    response = await io.fetch(call.url, {
      method: call.method,
      headers: call.headers,
      signal: io.signal,
      ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
    });
  } catch (error) {
    if (io.signal.aborted || isAbort(error)) throw error;
    throw new ProviderConnectionError(systemErrorCode(error), { cause: error });
  }
  if (response.ok) return response;

  let raw = "";
  try {
    raw = (await response.text()).slice(0, MAX_ERROR_BODY_CHARS);
  } catch (error) {
    if (io.signal.aborted) throw error;
  }
  const retryAt = parseRetryAfter(response.headers.get("retry-after"), io.now?.() ?? new Date());
  throw new ProviderApiError({
    provider: call.provider,
    status: response.status,
    body: readErrorBody(raw),
    noRetry: response.headers.get("x-should-retry") === "false",
    ...(retryAt === undefined ? {} : { retryAt }),
  });
}

/** Parses a 2xx JSON body, or throws a `ProviderProtocolError` naming what was wrong. */
export async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  let raw: string;
  try {
    raw = await response.text();
  } catch (error) {
    if (signal.aborted || isAbort(error)) throw error;
    throw new ProviderConnectionError(systemErrorCode(error), { cause: error });
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new ProviderProtocolError("response body is not JSON");
  }
}

/** Parses one stream event's data, or throws a `ProviderProtocolError`. */
export function parseEventData(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    throw new ProviderProtocolError("stream event is not JSON");
  }
}

/** The body of a 2xx streaming response, or a `ProviderProtocolError` when there is none. */
export function streamBody(response: Response): ReadableStream<Uint8Array> {
  if (response.body === null) throw new ProviderProtocolError("streaming response has no body");
  return response.body;
}

/**
 * Wraps reading a stream so a dropped connection becomes a
 * `ProviderConnectionError` (transient) instead of an untyped runtime error.
 */
export async function guardStream<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (
      signal.aborted ||
      isAbort(error) ||
      error instanceof ProviderApiError ||
      error instanceof ProviderProtocolError ||
      error instanceof ProviderConnectionError
    ) {
      throw error;
    }
    throw new ProviderConnectionError(systemErrorCode(error), { cause: error });
  }
}

/** Reads a property of an unknown value without assuming its shape. */
export function prop(source: unknown, key: string): unknown {
  return typeof source === "object" && source !== null
    ? (source as Record<string, unknown>)[key]
    : undefined;
}

/** A property as a string, or undefined. */
export function str(source: unknown, key: string): string | undefined {
  const value = prop(source, key);
  return typeof value === "string" ? value : undefined;
}

/** A property as a non-negative finite number, or undefined. Used for token counts. */
export function count(source: unknown, key: string): number | undefined {
  const value = prop(source, key);
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** A property as an array, or an empty array. */
export function list(source: unknown, key: string): readonly unknown[] {
  const value = prop(source, key);
  return Array.isArray(value) ? (value as unknown[]) : [];
}

/**
 * Parses tool-call arguments. Only a JSON object is accepted; anything else
 * yields an error string the model is shown, and the call is not executed.
 */
export function parseToolArguments(
  raw: unknown,
): { input: Readonly<Record<string, unknown>> } | { inputError: string } {
  let value: unknown = raw;
  if (typeof raw === "string") {
    if (raw.trim() === "") return { input: {} };
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      return { inputError: "the tool arguments were not valid JSON" };
    }
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { inputError: "the tool arguments must be a JSON object" };
  }
  return { input: value as Record<string, unknown> };
}

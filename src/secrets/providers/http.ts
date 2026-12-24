import { Secret } from "../secret.js";
import { SecretError } from "../types.js";
import type { SecretErrorCode } from "../types.js";

/** A provider answer larger than this is refused. Every supported service caps a secret at 64 KiB or less. */
export const MAX_SECRET_RESPONSE_CHARS = 1_048_576;

/** How long one HTTP call to a secret service may take. */
export const DEFAULT_SECRET_HTTP_TIMEOUT_MS = 15_000;

/**
 * The HTTP boundary of the HTTP-API providers: the subset of `fetch` they
 * use. The global `fetch` satisfies it; tests pass a scripted function.
 */
export type SecretFetch = (
  url: string,
  init: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    /** Always `error`: a credential is never sent on to wherever a redirect points. */
    redirect: "error";
  },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}>;

/** One request to a secret service. */
export interface SecretHttpRequest {
  readonly method: "GET" | "POST";
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** A completed exchange: any status, body parsed as JSON when it is JSON. */
export interface SecretHttpResponse {
  readonly status: number;
  /** The parsed body; undefined when the body is empty or not JSON. */
  readonly json: unknown;
  /** Reads a response header (case-insensitive); null when absent. */
  header(name: string): string | null;
}

/**
 * Sends one request and parses the answer.
 *
 * Invariants: redirects are refused; a connection failure, a timeout or an
 * oversized body becomes a {@link SecretError} that names the secret and the
 * service and nothing else (never the URL's query, a header or a body); the
 * response body is returned to the provider only as parsed JSON and is never
 * put into an error by this function.
 */
export async function secretHttp(
  fetch: SecretFetch,
  request: SecretHttpRequest,
  secretName: string,
  service: string,
): Promise<SecretHttpResponse> {
  const timeout = AbortSignal.timeout(request.timeoutMs ?? DEFAULT_SECRET_HTTP_TIMEOUT_MS);
  const signal =
    request.signal === undefined ? timeout : AbortSignal.any([request.signal, timeout]);
  let status: number;
  let text: string;
  let headers: { get(name: string): string | null };
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: { ...request.headers },
      ...(request.body === undefined ? {} : { body: request.body }),
      signal,
      redirect: "error",
    });
    status = response.status;
    headers = response.headers;
    text = await response.text();
  } catch {
    // The cause is dropped on purpose: a fetch error can quote the URL.
    throw new SecretError(
      "unavailable",
      `secret '${secretName}': ${service} could not be reached`,
      secretName,
    );
  }
  if (text.length > MAX_SECRET_RESPONSE_CHARS) {
    throw new SecretError(
      "invalid",
      `secret '${secretName}': ${service} sent an oversized answer`,
      secretName,
    );
  }
  let json: unknown;
  try {
    json = text.trim() === "" ? undefined : (JSON.parse(text) as unknown);
  } catch {
    json = undefined;
  }
  return { status, json, header: (name) => headers.get(name) };
}

/** The default meaning of an HTTP status from a secret service. */
export function codeForStatus(status: number): SecretErrorCode {
  if (status === 401 || status === 403) return "access-denied";
  if (status === 404) return "not-found";
  if (status === 408 || status === 429 || status >= 500) return "unavailable";
  return "invalid";
}

/** Builds the error for a failed call. The message states the service and the status, never the body. */
export function httpFailure(
  secretName: string,
  service: string,
  status: number,
  code: SecretErrorCode = codeForStatus(status),
): SecretError {
  const what: Record<SecretErrorCode, string> = {
    "access-denied": "refused the request",
    "not-found": "has no such secret",
    unavailable: "is unavailable",
    invalid: "rejected the request",
    "not-declared": "rejected the request",
    "unknown-scheme": "rejected the request",
  };
  return new SecretError(
    code,
    `secret '${secretName}': ${service} ${what[code]} (HTTP ${String(status)})`,
    secretName,
  );
}

/** Builds the error for an answer that does not have the documented shape. */
export function badAnswer(secretName: string, service: string, what: string): SecretError {
  return new SecretError("invalid", `secret '${secretName}': ${service} ${what}`, secretName);
}

/** Narrows a parsed JSON value to an object, or returns undefined. */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Decodes base64 into text, refusing bytes that are not valid UTF-8: a binary
 * secret silently turned into replacement characters would be a wrong secret.
 * Returns null when the input is not text.
 */
export function base64ToText(data: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(data, "base64"));
  } catch {
    return null;
  }
}

/**
 * Where a provider gets the credential it presents to its own service.
 * `invalidate` is called after the service rejected the credential, so the
 * next `get` obtains a new one.
 */
export interface CredentialSource<T> {
  get(signal?: AbortSignal): Promise<T>;
  invalidate(): void;
}

/** A source of bearer tokens. */
export type TokenSource = CredentialSource<Secret>;

/** A freshly issued token and when it stops being valid. */
export interface IssuedToken {
  readonly token: Secret;
  readonly expiresAt?: Date;
}

/** What {@link cachedTokenSource} needs besides the loader. */
export interface TokenCacheOptions {
  readonly now: () => Date;
  /** Called with each new token so it is registered with the redactor, like any other secret. */
  readonly onResolved?: (value: string) => void;
  /** A token is renewed this long before it expires. Default one minute. */
  readonly marginMs?: number;
  /** Lifetime assumed for a token issued without an expiry. Default five minutes. */
  readonly fallbackTtlMs?: number;
}

/**
 * Caches an issued token in memory until shortly before it expires.
 *
 * Invariants: concurrent callers share one token request; every token is
 * passed to `onResolved` before it is returned; a failed request caches
 * nothing; nothing is written to disk.
 */
export function cachedTokenSource(
  load: (signal?: AbortSignal) => Promise<IssuedToken>,
  options: TokenCacheOptions,
): TokenSource {
  const marginMs = options.marginMs ?? 60_000;
  const fallbackTtlMs = options.fallbackTtlMs ?? 300_000;
  let cached: { token: Secret; staleAt: number } | undefined;
  let running: Promise<Secret> | undefined;
  return {
    get(signal?: AbortSignal): Promise<Secret> {
      if (cached !== undefined && options.now().getTime() < cached.staleAt) {
        return Promise.resolve(cached.token);
      }
      running ??= (async () => {
        try {
          const issued = await load(signal);
          options.onResolved?.(issued.token.reveal());
          const issuedAt = options.now().getTime();
          const staleAt =
            issued.expiresAt === undefined
              ? issuedAt + fallbackTtlMs
              : issued.expiresAt.getTime() - marginMs;
          cached = { token: issued.token, staleAt };
          return issued.token;
        } finally {
          running = undefined;
        }
      })();
      return running;
    },
    invalidate(): void {
      cached = undefined;
    },
  };
}

/** The part of a resolver a credential source needs. */
export interface SecretLookup {
  get(name: string, signal?: AbortSignal): Promise<Secret>;
  invalidate(name: string): void;
}

/**
 * A token source backed by a declared secret: the bootstrap credential of a
 * vault is itself a secret, declared like any other (usually `env:` or `file:`).
 */
export function secretTokenSource(lookup: SecretLookup, name: string): TokenSource {
  return {
    get: (signal) => lookup.get(name, signal),
    invalidate: () => {
      lookup.invalidate(name);
    },
  };
}

/**
 * Calls a service with a credential and, if the service answers 401 (or a
 * status the provider names), obtains a new credential and calls exactly
 * once more.
 *
 * Invariant: at most one retry, and none when the source hands back the same
 * token, since repeating a rejected credential cannot succeed.
 */
export async function withTokenRetry(
  tokens: TokenSource,
  call: (token: Secret) => Promise<SecretHttpResponse>,
  rejected: (response: SecretHttpResponse) => boolean = (response) => response.status === 401,
  signal?: AbortSignal,
): Promise<SecretHttpResponse> {
  const first = await tokens.get(signal);
  const response = await call(first);
  if (!rejected(response)) return response;
  tokens.invalidate();
  const second = await tokens.get(signal);
  if (second.equals(first)) return response;
  return call(second);
}

/**
 * Reads an OAuth-style token answer: `access_token` plus a lifetime given as
 * `expires_in` (seconds from now) or `expires_on` (seconds since the epoch),
 * each as a number or a numeric string, because services differ.
 * Returns null when there is no usable token.
 */
export function readTokenAnswer(json: unknown, now: Date): IssuedToken | null {
  const body = asRecord(json);
  const token = body?.["access_token"];
  if (typeof token !== "string" || token === "") return null;
  const seconds = (value: unknown): number | undefined => {
    const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
    return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined;
  };
  const expiresIn = seconds(body?.["expires_in"]);
  const expiresOn = seconds(body?.["expires_on"]);
  const expiresAt =
    expiresIn !== undefined
      ? new Date(now.getTime() + expiresIn * 1000)
      : expiresOn !== undefined
        ? new Date(expiresOn * 1000)
        : undefined;
  return expiresAt === undefined
    ? { token: new Secret(token) }
    : { token: new Secret(token), expiresAt };
}

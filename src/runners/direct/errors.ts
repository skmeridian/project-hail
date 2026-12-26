import type { ClassifiedError, RetryClass } from "../../core/types.js";
import { redact } from "../../util/redact.js";
import type { FailureVerdict } from "../types.js";
import type { ProviderKind } from "./types.js";

/** Longest provider message kept in an error. Bodies can echo the prompt; a bound keeps logs small. */
const MAX_MESSAGE_CHARS = 300;

/** What a provider's error body said, reduced to the fields both wire formats share. */
export interface ProviderErrorBody {
  /** Broad category, such as `rate_limit_error`. */
  readonly type?: string;
  /** Specific cause, such as `enforced_spend_limit_reached`. */
  readonly code?: string;
  readonly message?: string;
}

/**
 * The provider answered with an error: an HTTP error status, or an error
 * event inside a stream that had already started (`status` is then null).
 * The message never contains a request header, so it cannot carry the key.
 */
export class ProviderApiError extends Error implements ClassifiedError {
  readonly provider: ProviderKind;
  readonly status: number | null;
  readonly errorType: string | undefined;
  readonly errorCode: string | undefined;
  /** When the provider said to come back, if it did. */
  readonly retryAt?: Date;
  /** The provider's explicit "do not retry" (`x-should-retry: false`). */
  readonly noRetry: boolean;

  constructor(init: {
    provider: ProviderKind;
    status: number | null;
    body: ProviderErrorBody;
    retryAt?: Date;
    noRetry?: boolean;
  }) {
    const said = redact((init.body.message ?? "").slice(0, MAX_MESSAGE_CHARS));
    const label = [init.body.type, init.body.code].filter((part) => part !== undefined).join("/");
    const where = init.status === null ? "stream error" : `HTTP ${String(init.status)}`;
    super([where, label, said].filter((part) => part !== "").join(": "));
    this.name = "ProviderApiError";
    this.provider = init.provider;
    this.status = init.status;
    this.errorType = init.body.type;
    this.errorCode = init.body.code;
    this.noRetry = init.noRetry ?? false;
    if (init.retryAt !== undefined) this.retryAt = init.retryAt;
  }

  /** Structural retry class for the worker: quota and auth problems are never blind-retried. */
  get retryClass(): RetryClass {
    const verdict = classifyDirectError(this, { local: false });
    if (verdict.class !== "capacity" || this.noRetry) return "fatal";
    return this.retryAt === undefined ? "transient" : "rate-limited";
  }
}

/** No response arrived: refused connection, DNS failure, reset, TLS failure. Always transient. */
export class ProviderConnectionError extends Error implements ClassifiedError {
  readonly retryClass = "transient" as const;
  /** The system error code (`ECONNREFUSED`, `ENOTFOUND`), when the runtime exposed one. */
  readonly code: string | undefined;

  constructor(code: string | undefined, options?: ErrorOptions) {
    super(code === undefined ? "connection failed" : `connection failed: ${code}`, options);
    this.name = "ProviderConnectionError";
    this.code = code;
  }
}

/** The provider answered 2xx with something this client cannot read. Not retried blindly. */
export class ProviderProtocolError extends Error implements ClassifiedError {
  readonly retryClass = "fatal" as const;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ProviderProtocolError";
  }
}

/**
 * The request names a key variable that is not set on this host. Raised before
 * any network call. The message holds the variable's name, never a value.
 */
export class MissingCredentialError extends Error implements ClassifiedError {
  readonly retryClass = "fatal" as const;

  constructor(variable: string) {
    super(`the environment variable ${variable} is not set`);
    this.name = "MissingCredentialError";
  }
}

/**
 * Codes and types that mean "the paid allowance is gone", from the two
 * providers' published error references. Matching is on these structured
 * fields, never on message text.
 */
const QUOTA_MARKERS: ReadonlySet<string> = new Set([
  "insufficient_quota",
  "credit_balance_exhausted",
  "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded",
  "enforced_spend_limit_reached",
  "contract_spend_limit_reached",
  "linked_organization_spend_limit_reached",
  "linked_organization_billing_unavailable",
  "billing_error",
]);

const AUTH_TYPES: ReadonlySet<string> = new Set(["authentication_error", "permission_error"]);

const CAPACITY_TYPES: ReadonlySet<string> = new Set([
  "overloaded_error",
  "api_error",
  "timeout_error",
  "rate_limit_error",
  "service_unavailable_error",
  "server_error",
]);

function isQuota(error: ProviderApiError): boolean {
  return (
    (error.errorCode !== undefined && QUOTA_MARKERS.has(error.errorCode)) ||
    (error.errorType !== undefined && QUOTA_MARKERS.has(error.errorType))
  );
}

function classifyApiError(error: ProviderApiError): FailureVerdict["class"] {
  const { status, errorType } = error;
  if (status === null) {
    // An error event inside a 200 stream has no status; its type is all there is.
    if (isQuota(error)) return "usage-exhausted";
    if (errorType !== undefined && AUTH_TYPES.has(errorType)) return "auth";
    if (errorType !== undefined && CAPACITY_TYPES.has(errorType)) return "capacity";
    return "failed";
  }
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "usage-exhausted";
  if (status === 429) return isQuota(error) ? "usage-exhausted" : "capacity";
  if (status === 408 || status >= 500) return error.noRetry ? "failed" : "capacity";
  return "failed";
}

/**
 * Maps a thrown error to a failure class. Pure.
 *
 * - 401 and 403 are `auth`; 402 and a 429 carrying a quota code are `usage-exhausted`.
 * - Any other 429, a 408, every 5xx and every connection failure are
 *   `capacity`: transient, never exhaustion. That covers a local server that
 *   is down or still loading its model.
 * - A local endpoint has no allowance to exhaust, so `usage-exhausted` never
 *   comes out for `local: true`; it is reported as `capacity` instead.
 * - A key variable that is not set is `auth`.
 * - Everything else, including an aborted run and an unreadable reply, is `failed`.
 */
export function classifyDirectError(
  error: unknown,
  options: { readonly local: boolean },
): FailureVerdict {
  if (error instanceof ProviderApiError) {
    let failure = classifyApiError(error);
    if (failure === "usage-exhausted" && options.local) failure = "capacity";
    return {
      ...{ class: failure, detail: error.message },
      ...(error.retryAt === undefined ? {} : { resetAt: error.retryAt }),
      ...(refusedAtOnce(error.status) ? {} : { replyLost: true }),
    };
  }
  if (error instanceof ProviderConnectionError) {
    return { class: "capacity", detail: error.message, replyLost: true };
  }
  if (error instanceof MissingCredentialError) {
    return { class: "auth", detail: error.message };
  }
  if (error instanceof ProviderProtocolError) {
    return { class: "failed", detail: error.message };
  }
  if (isAbort(error)) return { class: "failed", detail: "aborted" };
  const detail = error instanceof Error ? redact(error.message).slice(0, MAX_MESSAGE_CHARS) : "";
  return detail === "" ? { class: "failed" } : { class: "failed", detail };
}

/**
 * Whether a status says that the provider turned the request away. An error
 * inside a stream that had begun has none, and a 408 or an ordinary 5xx may
 * come from a server between the two while the model was at work.
 */
function refusedAtOnce(status: number | null): boolean {
  if (status === null || status === 408) return false;
  return status < 500 || status === 503 || status === 529;
}

/** True for the error a cancelled `fetch` or stream read rejects with. */
export function isAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  );
}

/**
 * Reads a `Retry-After` value: a number of seconds or an HTTP date. Returns
 * undefined for anything else, so a malformed header never becomes a wait.
 */
export function parseRetryAfter(value: string | null, now: Date): Date | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    return new Date(now.getTime() + Math.ceil(Number(trimmed) * 1000));
  }
  // An HTTP date starts with a weekday name. Anything else is not handed to the
  // date parser, which would happily read a stray number as a year.
  if (!/^[A-Za-z]{3,9}, /u.test(trimmed)) return undefined;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : new Date(at);
}

function field(source: unknown, key: string): unknown {
  return typeof source === "object" && source !== null
    ? (source as Record<string, unknown>)[key]
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Reduces an error body to type, code and message. It accepts the OpenAI
 * shape (`error.code`), the Anthropic shape (`error.details.error_code`) and
 * the bare `{"error": "text"}` some local servers send. Anything unreadable
 * yields an empty result; classification then falls back to the status.
 */
export function readErrorBody(raw: string): ProviderErrorBody {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw.trim() === "" ? {} : { message: raw.trim() };
  }
  const error = field(parsed, "error");
  if (typeof error === "string") return { message: error };
  const type = text(field(error, "type"));
  const code = text(field(field(error, "details"), "error_code")) ?? text(field(error, "code"));
  const message = text(field(error, "message"));
  return {
    ...(type === undefined ? {} : { type }),
    ...(code === undefined ? {} : { code }),
    ...(message === undefined ? {} : { message }),
  };
}

/** Finds a system error code (`ECONNREFUSED`) in an error's cause chain, without reading messages. */
export function systemErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    const code = field(current, "code");
    if (typeof code === "string" && code !== "") return code;
    const nested = field(current, "errors");
    if (Array.isArray(nested) && nested.length > 0) {
      const inner = systemErrorCode(nested[0]);
      if (inner !== undefined) return inner;
    }
    current = field(current, "cause");
  }
  return undefined;
}

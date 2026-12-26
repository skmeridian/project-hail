import type { JsonValue, Logger } from "../core/types.js";

/**
 * Shared pieces of the OTLP/HTTP JSON exporters, written against the
 * OpenTelemetry Protocol specification 1.12.0
 * (https://opentelemetry.io/docs/specs/otlp/, checked 2026-12-24) and the
 * example payloads in the `opentelemetry-proto` repository. The rules that
 * matter here: `POST` with `Content-Type: application/json`; lowerCamelCase
 * field names; 64-bit integers as decimal strings; enum values as integers;
 * trace and span ids as hexadecimal strings.
 */

/** The three OTLP signals and their default URL paths. */
export const OTLP_PATHS = {
  metrics: "/v1/metrics",
  logs: "/v1/logs",
  traces: "/v1/traces",
} as const;

/** An OTLP signal. */
export type OtlpSignal = keyof typeof OTLP_PATHS;

/** The part of an HTTP response the exporters read. The global `Response` satisfies it. */
export interface HttpResponseLike {
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** The HTTP boundary of the exporters. The global `fetch` satisfies it. */
export type HttpPost = (
  url: string,
  init: {
    readonly method: "POST";
    readonly headers: Record<string, string>;
    readonly body: string;
    readonly signal?: AbortSignal;
  },
) => Promise<HttpResponseLike>;

/** Where and how one signal is sent. */
export interface OtlpTarget {
  /** The full URL of the signal, such as `http://collector.internal:4318/v1/metrics`. See {@link otlpUrl}. */
  readonly url: string;
  /** Extra request headers, such as an authorization header. Values are secrets: never logged. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Tries per flush, at least 1. Default 2: a flush at the end of a short invocation cannot wait long. */
  readonly maxAttempts?: number;
  /** Abort a request after this long. Default 10 seconds. */
  readonly timeoutMs?: number;
  /** Upper bound on one wait between tries, also applied to `Retry-After`. Default 5 seconds. */
  readonly maxRetryDelayMs?: number;
}

/** Dependencies of every OTLP exporter. */
export interface OtlpDeps {
  readonly post: HttpPost;
  /** A `Clock`'s `sleep`, used between tries. */
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => Date;
  readonly log?: Logger | undefined;
}

/** What became of one export request. */
export type OtlpSendResult =
  | {
      readonly ok: true;
      /** Items the receiver refused in a partial success; 0 for a full success. */
      readonly rejected: number;
    }
  | {
      readonly ok: false;
      /** The last HTTP status, or null when no response arrived. */
      readonly status: number | null;
      /** Requests made. */
      readonly attempts: number;
    };

/**
 * Builds a signal URL from a collector base URL. Tolerates a trailing slash,
 * and a URL that already ends with the signal's path, because backends name
 * their endpoint in either form.
 */
export function otlpUrl(baseUrl: string, signal: OtlpSignal): string {
  const base = baseUrl.replace(/\/+$/u, "");
  return base.endsWith(OTLP_PATHS[signal]) ? base : `${base}${OTLP_PATHS[signal]}`;
}

/** Nanoseconds since the Unix epoch as a decimal string (a 64-bit integer in OTLP JSON). */
export function unixNanos(date: Date): string {
  return `${String(date.getTime())}000000`;
}

/** An OTLP `AnyValue` in its JSON form. */
export type OtlpAnyValue =
  | { readonly stringValue: string }
  | { readonly boolValue: boolean }
  | { readonly intValue: string }
  | { readonly doubleValue: number }
  | { readonly arrayValue: { readonly values: readonly OtlpAnyValue[] } }
  | { readonly kvlistValue: { readonly values: readonly OtlpKeyValue[] } };

/** An OTLP `KeyValue` in its JSON form. */
export interface OtlpKeyValue {
  readonly key: string;
  readonly value: OtlpAnyValue;
}

function isJsonArray(value: JsonValue): value is readonly JsonValue[] {
  return Array.isArray(value);
}

/** Converts a JSON value to an OTLP `AnyValue`. `null` has no OTLP form and becomes an empty string. */
export function toAnyValue(value: JsonValue): OtlpAnyValue {
  if (value === null) return { stringValue: "" };
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? { intValue: String(value) } : { doubleValue: value };
  }
  if (isJsonArray(value)) {
    return { arrayValue: { values: value.map((item) => toAnyValue(item)) } };
  }
  return { kvlistValue: { values: toAttributes(value) } };
}

/** Converts a flat record to OTLP attributes, in key order of the record. */
export function toAttributes(fields: Readonly<Record<string, JsonValue>>): OtlpKeyValue[] {
  return Object.entries(fields).map(([key, value]) => ({ key, value: toAnyValue(value) }));
}

/** The `resource` object shared by all three signals: who is reporting (`service.name` and friends). */
export function otlpResource(attributes: Readonly<Record<string, string>>): {
  attributes: OtlpKeyValue[];
} {
  return { attributes: toAttributes(attributes) };
}

/** The instrumentation scope written into every payload. */
export const OTLP_SCOPE = { name: "hail" } as const;

const RETRYABLE: readonly number[] = [408, 429, 502, 503, 504];

function retryDelayMs(response: HttpResponseLike, now: Date, attempt: number, cap: number): number {
  const header = response.headers.get("retry-after");
  let delay = 500 * attempt;
  if (header !== null) {
    const seconds = Number(header.trim());
    const at = Date.parse(header);
    if (header.trim() !== "" && Number.isFinite(seconds)) delay = seconds * 1000;
    else if (Number.isFinite(at)) delay = at - now.getTime();
  }
  return Math.min(cap, Math.max(0, delay));
}

async function rejectedCount(response: HttpResponseLike): Promise<number> {
  try {
    const parsed: unknown = JSON.parse(await response.text());
    if (typeof parsed !== "object" || parsed === null) return 0;
    const partial: unknown = (parsed as Record<string, unknown>)["partialSuccess"];
    if (typeof partial !== "object" || partial === null) return 0;
    for (const [key, value] of Object.entries(partial)) {
      if (key.startsWith("rejected")) {
        const count = Number(value);
        return Number.isFinite(count) ? count : 0;
      }
    }
  } catch {
    // An unreadable success body is still a success.
  }
  return 0;
}

/**
 * Posts one OTLP/HTTP JSON request and never rejects.
 *
 * Follows the specification's client rules: a 200 is success (a partial
 * success is not retried, only reported); 408, 429, 502, 503 and 504 are
 * retried, honouring `Retry-After` up to a cap; every other status is final.
 * A network error or timeout is retried like a 503. Failures are logged by
 * signal and status only: the URL and the headers can hold credentials and
 * are never logged.
 */
export async function sendOtlp(
  deps: OtlpDeps,
  target: OtlpTarget,
  signal: OtlpSignal,
  body: unknown,
): Promise<OtlpSendResult> {
  const attempts = Math.max(1, target.maxAttempts ?? 2);
  const cap = target.maxRetryDelayMs ?? 5000;
  const text = JSON.stringify(body);
  let status: number | null = null;
  let made = 0;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    made = attempt;
    let delay = Math.min(cap, 500 * attempt);
    try {
      const response = await deps.post(target.url, {
        method: "POST",
        headers: { ...target.headers, "content-type": "application/json" },
        body: text,
        signal: AbortSignal.timeout(target.timeoutMs ?? 10_000),
      });
      status = response.status;
      if (status >= 200 && status < 300) {
        const rejected = await rejectedCount(response);
        if (rejected > 0) deps.log?.event("otlp.export.rejected", { signal, rejected });
        return { ok: true, rejected };
      }
      if (!RETRYABLE.includes(status)) break;
      delay = retryDelayMs(response, deps.now(), attempt, cap);
    } catch {
      status = null;
    }
    if (attempt < attempts) await deps.sleep(delay);
  }
  deps.log?.event("otlp.export.failed", { signal, status, attempts: made });
  return { ok: false, status, attempts: made };
}

/**
 * A bounded buffer for push exporters. When full, the oldest item is dropped
 * and counted, so a receiver that is down costs a fixed amount of memory.
 */
export class BoundedBuffer<T> {
  private items: T[] = [];
  private droppedCount = 0;

  constructor(private readonly capacity: number) {}

  add(item: T): void {
    if (this.items.length >= Math.max(1, this.capacity)) {
      this.items.shift();
      this.droppedCount += 1;
    }
    this.items.push(item);
  }

  /** Removes and returns everything buffered. */
  take(): T[] {
    const taken = this.items;
    this.items = [];
    return taken;
  }

  /** Items dropped since the buffer was created. */
  get dropped(): number {
    return this.droppedCount;
  }
}

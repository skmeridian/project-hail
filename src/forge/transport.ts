import type { Clock } from "../core/types.js";
import { redact } from "../util/redact.js";
import { assertMayLeave, isSendRefusal } from "../util/sendCheck.js";
import { etagCacheKey } from "./etagCache.js";
import type { EtagCache } from "./etagCache.js";
import { DEFAULT_BUCKET, headerRatePolicy } from "./rateBudget.js";
import type {
  RateBudgetTracker,
  RateLimitSignal,
  RatePolicy,
  RequestEffect,
} from "./rateBudget.js";
import { HostError, RateLimited } from "./types.js";
import type { AccessToken, HostErrorKind, HttpRequest } from "./types.js";
import type { HttpResponse, HttpTransport, TokenProvider } from "./types.js";

/** The part of a `fetch` response the transport reads. The global `fetch` satisfies it. */
export interface FetchResponse {
  readonly status: number;
  readonly headers: { forEach(callback: (value: string, name: string) => void): void };
  text(): Promise<string>;
  /** The body as it arrives. Absent: `text()` is read whole. */
  readonly body?: AsyncIterable<Uint8Array> | null;
}

/** The part of `fetch` the transport calls. Injected, so tests never open a socket. */
export type FetchFn = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    redirect: "follow" | "manual";
  },
) => Promise<FetchResponse>;

/** Bounded retry of reads that failed for a reason expected to pass. */
export interface RetryOptions {
  /** Total tries for one `GET`, the first included. 1 disables retry. */
  readonly attempts: number;
  /** Wait before the second try; doubled for each later one. */
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

/** Construction options for {@link FetchTransport}. */
export interface FetchTransportOptions {
  /** API base of the forge instance. A request `path` is resolved against it. */
  readonly baseUrl: string;
  readonly fetch: FetchFn;
  readonly tokens: TokenProvider;
  readonly clock: Clock;
  /** Sent with every request (media type, API version, user agent). Names are case-insensitive. */
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  /** Other origins that may receive the credential (for example an uploads host). The base origin always may. */
  readonly extraOrigins?: readonly string[];
  /** How the forge reports rate limits. Defaults to the `x-ratelimit-*` headers. */
  readonly ratePolicy?: RatePolicy;
  /**
   * The budget a request draws from. When set, a request to an exhausted one
   * is refused locally instead of sent. Transports that spend from the same
   * account share the tracker.
   */
  readonly budgetFor?: (request: HttpRequest) => RateBudgetTracker;
  /**
   * What a request does. Defaults to its method: a `GET` reads and all else
   * writes. A transport that carries only reads says so here, because a
   * GraphQL query is a `POST`.
   */
  readonly effectOf?: (request: HttpRequest) => RequestEffect;
  /** Which bucket a request draws from, for the local refusal. Defaults to one shared bucket. */
  readonly bucketOf?: (request: HttpRequest) => string;
  /** When set, `GET`s without an explicit `etag` are made conditional transparently. */
  readonly etagCache?: EtagCache;
  readonly retry?: Partial<RetryOptions>;
  /**
   * Per-try time limit, the answer's body included. Defaults to
   * {@link REQUEST_TIMEOUT_MS}, and for a request that keeps only the end of a
   * long body (`tailBytes`) to {@link DOWNLOAD_TIMEOUT_MS}. A read that exceeds
   * it fails as `transient`; the outcome of a write is then unknown.
   */
  readonly timeoutMs?: number;
  /**
   * True for a transport that only signs in: its requests change nothing on
   * the forge, and one answer can serve several jobs, so no job's send check
   * is asked for them.
   */
  readonly signsIn?: boolean;
  /** Called by a diagnostic read with the response's Date header, if present. */
  readonly onDateHeader?: (value: string | undefined) => void;
}

/**
 * How long an answer may take. GitHub ends a request itself after 10 seconds
 * of work; three times that leaves room for the way there and back. Without a
 * limit one request that hangs would hold every later write of the process.
 */
export const REQUEST_TIMEOUT_MS = 30_000;
/** The same for the end of a long log, which is read as a whole while it downloads. */
export const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;

const DEFAULT_RETRY: RetryOptions = { attempts: 3, baseDelayMs: 500, maxDelayMs: 8_000 };
const MESSAGE_LIMIT = 300;

/**
 * A write whose request was sent but whose outcome is not known: the
 * connection failed, the try timed out, the caller aborted it in flight, or
 * the forge answered with a server error or an unreadable body. The forge may or may not have applied it.
 *
 * The caller must find out by reading (is the comment there, is the pull
 * request merged, where is the branch head) before it sends the write
 * again. It is `transient` so the job is retried, but the retry has to
 * start with that read.
 */
export class WriteOutcomeUnknown extends HostError {
  readonly outcomeUnknown = true as const;
  constructor(message: string, status?: number, options?: ErrorOptions) {
    super("transient", message, status, options);
    this.name = "WriteOutcomeUnknown";
  }
}

/** True when a write may have been applied even though it threw. */
export function isOutcomeUnknown(err: unknown): err is WriteOutcomeUnknown {
  return err instanceof WriteOutcomeUnknown;
}

/** The `HostError` kind for an error status that is not a rate limit. */
export function errorKindForStatus(status: number): HostErrorKind {
  if (status === 401 || status === 403) return "forbidden";
  if (status === 404 || status === 410) return "not_found";
  if (status === 409) return "conflict";
  if (status === 408 || status === 425 || status >= 500) return "transient";
  return "validation";
}

function lowerCased(headers: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) out[name.toLowerCase()] = value;
  return out;
}

function authorization(token: AccessToken): string {
  if (token.scheme === "basic") {
    const pair = `${token.username ?? ""}:${token.value}`;
    return `Basic ${Buffer.from(pair, "utf8").toString("base64")}`;
  }
  return `${token.scheme === "bearer" ? "Bearer" : "token"} ${token.value}`;
}

/**
 * The last `max` bytes of a body. Invariant: about `max` bytes are held at
 * any time, however long the body is; what falls out is not kept anywhere.
 */
async function readTail(
  response: FetchResponse,
  max: number,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  const kept: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  const parts = response.body ?? [Buffer.from(await response.text(), "utf8")];
  for await (const part of parts) {
    kept.push(part);
    size += part.length;
    for (let first = kept[0]; first !== undefined && size - first.length >= max; first = kept[0]) {
      kept.shift();
      size -= first.length;
      truncated ||= first.length > 0;
    }
  }
  const bytes = Buffer.concat(kept);
  const cut = Math.max(0, bytes.length - max);
  return { text: bytes.subarray(cut).toString("utf8"), truncated: truncated || cut > 0 };
}

function parseJson(text: string, contentType: string | undefined, status: number): unknown {
  if (text === "") return undefined;
  const declaredJson = contentType !== undefined && /[/+]json\b/iu.test(contentType);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    if (!declaredJson) return undefined;
    // The parser's own error quotes the body, and an answer may hold a credential: it stops here.
    throw new HostError("transient", "the forge sent a JSON body that was cut off", status);
  }
}

/** A short, redacted description of an error body. Forge text is untrusted: it is data for a message, nothing more. */
function describeBody(text: string): string {
  let message = text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && "message" in parsed) {
      const field: unknown = parsed.message;
      if (typeof field === "string") message = field;
    }
  } catch {
    // Not JSON: describe the raw text.
  }
  const flat = redact(message).replace(/\s+/gu, " ").trim();
  return flat.length > MESSAGE_LIMIT ? `${flat.slice(0, MESSAGE_LIMIT)}…` : flat;
}

/**
 * The `fetch`-based {@link HttpTransport} shared by every forge adapter.
 *
 * What it guarantees:
 * - A response is returned only for success and 304. Every other outcome is
 *   a typed `HostError`; a rate limit is a `RateLimited` with its reset time.
 * - The credential is sent only to the instance's own origin (plus origins
 *   listed explicitly), and never appears in an error or a log.
 * - Only `GET` is retried, and only for failures expected to pass. A write
 *   is sent at most once, because replaying it could apply it twice; when
 *   its outcome cannot be known it throws {@link WriteOutcomeUnknown}.
 * - Directly before a write leaves, and before it is sent again with a fresh
 *   credential, the send check of the job that made it is asked
 *   (`assertMayLeave`). It may have waited in line since it was asked first.
 * - A rejected credential (401) is dropped and the request is tried once
 *   more with a fresh one.
 */
export class FetchTransport implements HttpTransport {
  private readonly base: URL;
  private readonly origins: ReadonlySet<string>;
  private readonly defaults: Record<string, string>;
  private readonly policy: RatePolicy;
  private readonly retry: RetryOptions;

  constructor(private readonly options: FetchTransportOptions) {
    this.base = new URL(options.baseUrl.endsWith("/") ? options.baseUrl : `${options.baseUrl}/`);
    this.origins = new Set([
      this.base.origin,
      ...(options.extraOrigins ?? []).map((origin) => new URL(origin).origin),
    ]);
    this.defaults = lowerCased(options.defaultHeaders);
    this.policy = options.ratePolicy ?? headerRatePolicy();
    const retry = { ...DEFAULT_RETRY, ...options.retry };
    this.retry = { ...retry, attempts: Math.max(1, Math.floor(retry.attempts)) };
  }

  async request(request: HttpRequest): Promise<HttpResponse> {
    const url = this.resolve(request);
    const tries = request.method === "GET" ? this.retry.attempts : 1;
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await this.authorised(request, url);
      } catch (err) {
        const retryable = err instanceof HostError && err.kind === "transient";
        if (!retryable || attempt >= tries || request.signal?.aborted === true) throw err;
        const delay = Math.min(this.retry.baseDelayMs * 2 ** (attempt - 1), this.retry.maxDelayMs);
        await this.options.clock.sleep(delay, request.signal);
      }
    }
  }

  /** Resolves the request URL and refuses any origin the credential must not reach. */
  private resolve(request: HttpRequest): URL {
    if ((request.url === undefined) === (request.path === undefined)) {
      throw new HostError("validation", "a request needs exactly one of url and path");
    }
    let url: URL;
    try {
      url =
        request.url !== undefined
          ? new URL(request.url)
          : new URL((request.path ?? "").replace(/^\/+/u, ""), this.base);
    } catch (cause) {
      throw new HostError("validation", "the request URL is not valid", undefined, { cause });
    }
    if (!this.origins.has(url.origin)) {
      throw new HostError(
        "validation",
        `refusing to send a credential to ${url.origin}; it is not this forge instance`,
      );
    }
    return url;
  }

  /** One try, plus a single repeat with a fresh credential when the forge rejects the first. */
  private async authorised(request: HttpRequest, url: URL): Promise<HttpResponse> {
    const scope = {
      ...(request.repo === undefined ? {} : { repo: request.repo }),
      ...(request.identity === undefined ? {} : { identity: request.identity }),
    };
    for (let round = 0; ; round += 1) {
      const token = await this.options.tokens.token(scope);
      try {
        return await this.once(request, url, token);
      } catch (err) {
        // Everything transient that `once` throws happened at or after the send.
        // A refusal of the send check is the exception: it comes right before.
        if (err instanceof WriteOutcomeUnknown || isSendRefusal(err)) throw err;
        if (request.method !== "GET" && err instanceof HostError && err.kind === "transient") {
          throw new WriteOutcomeUnknown(err.message, err.status, { cause: err });
        }
        const rejected = err instanceof HostError && err.status === 401;
        if (!rejected) throw err;
        this.options.tokens.invalidate(scope);
        if (round > 0) throw err;
      }
    }
  }

  private async once(request: HttpRequest, url: URL, token: AccessToken): Promise<HttpResponse> {
    const { clock, etagCache } = this.options;
    const budget = this.options.budgetFor?.(request);
    await budget?.refresh();
    const effect =
      this.options.effectOf?.(request) ?? (request.method === "GET" ? "read" : "write");
    const bucket = this.options.bucketOf?.(request) ?? DEFAULT_BUCKET;
    const paused = budget?.blocked(bucket, clock.now(), effect);
    const past = effect === "write" && request.pastWritePause === true;
    // A pause of writes lets reads through, and with them this one kind of write.
    const block = past ? budget?.blocked(bucket, clock.now(), "read") : paused;
    if (block !== undefined && block !== null) {
      throw new RateLimited(
        `not sending ${request.method} ${url.pathname}: the ${block.scope} rate limit is in force`,
        block.scope,
        block.resetAt,
      );
    }

    const headers = { ...this.defaults, ...lowerCased(request.headers) };
    headers["authorization"] = authorization(token);
    let body: string | undefined;
    if (request.body !== undefined) {
      body = typeof request.body === "string" ? request.body : JSON.stringify(request.body);
      if (typeof request.body !== "string") headers["content-type"] ??= "application/json";
    }
    const cacheKey =
      etagCache !== undefined &&
      request.method === "GET" &&
      request.etag === undefined &&
      request.tailBytes === undefined
        ? etagCacheKey({
            identity: request.identity ?? "bot",
            scope: request.repo?.slug ?? "",
            accept: headers["accept"] ?? "",
            url: url.href,
          })
        : undefined;
    const cached = cacheKey === undefined ? undefined : etagCache?.get(cacheKey);
    const validator = request.etag ?? cached?.etag;
    if (validator !== undefined) headers["if-none-match"] = validator;

    if (effect === "write" && this.options.signsIn !== true) await assertMayLeave();
    const raw = await this.send(request, url, headers, body);
    const what = `${request.method} ${url.pathname} answered ${String(raw.status)}`;
    const refused = async (limit: RateLimitSignal): Promise<RateLimited> => {
      // Refused although writes were paused: the code host wants quiet, so nothing more is sent.
      const met = past && paused !== undefined && paused !== null ? "read" : effect;
      budget?.block(limit, met, clock.now());
      await budget?.share();
      return new RateLimited(`${what}: ${limit.scope} rate limit`, limit.scope, limit.resetAt);
    };
    budget?.observe(this.policy.budgetOf(raw.headers, clock.now()));

    if (raw.status === 304) {
      if (cached !== undefined) {
        return {
          status: cached.status,
          headers: { ...cached.headers, ...raw.headers },
          json: parseJson(cached.text, cached.headers["content-type"], cached.status),
          text: cached.text,
          notModified: false,
        };
      }
      return { ...raw, json: undefined, notModified: true };
    }
    if (raw.status >= 200 && raw.status < 300) {
      if (request.tailBytes !== undefined) return { ...raw, json: undefined, notModified: false };
      const json = parseJson(raw.text, raw.headers["content-type"], raw.status);
      const found = request.limitIn?.({ ...raw, json, notModified: false }) ?? null;
      if (found !== null) throw await refused({ ...found, bucket });
      const etag = raw.headers["etag"];
      if (cacheKey !== undefined && etag !== undefined && raw.status === 200) {
        etagCache?.set(cacheKey, { etag, status: 200, headers: raw.headers, text: raw.text });
      }
      return { ...raw, json, notModified: false };
    }

    const limit = this.policy.limitOf(raw.status, raw.headers, raw.text, clock.now());
    if (limit !== null) throw await refused(limit);
    const detail = describeBody(raw.text);
    throw new HostError(
      errorKindForStatus(raw.status),
      detail === "" ? what : `${what}: ${detail}`,
      raw.status,
    );
  }

  /** Performs the exchange. Network failures, time-outs and cut-off bodies become `transient`. */
  private async send(
    request: HttpRequest,
    url: URL,
    headers: Record<string, string>,
    body: string | undefined,
  ): Promise<{
    status: number;
    headers: Record<string, string>;
    text: string;
    truncated?: boolean;
  }> {
    const timeout = new AbortController();
    const usual = request.tailBytes === undefined ? REQUEST_TIMEOUT_MS : DOWNLOAD_TIMEOUT_MS;
    const timer = this.options.clock.setTimer(() => {
      timeout.abort();
    }, this.options.timeoutMs ?? usual);
    const signal =
      request.signal === undefined
        ? timeout.signal
        : AbortSignal.any([request.signal, timeout.signal]);
    try {
      // Aborted before anything left the host: nothing was sent, so the caller's reason stands.
      request.signal?.throwIfAborted();
    } catch (reason) {
      timer.cancel();
      throw reason;
    }
    try {
      const response = await this.options.fetch(url.href, {
        method: request.method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal,
        redirect: "follow",
      });
      const responseHeaders: Record<string, string> = {};
      response.headers.forEach((value, name) => {
        responseHeaders[name.toLowerCase()] = value;
      });
      this.options.onDateHeader?.(responseHeaders["date"]);
      const read =
        request.tailBytes === undefined
          ? { text: await response.text() }
          : await readTail(response, request.tailBytes);
      return { status: response.status, headers: responseHeaders, ...read };
    } catch (cause) {
      if (request.signal?.aborted === true) {
        // The caller gave up on a read: hand back its own reason untouched.
        if (request.method === "GET") throw cause;
        // A write was already on its way. Stopping to listen does not undo it.
        throw new WriteOutcomeUnknown(
          `${request.method} ${url.pathname} was aborted after it was sent`,
          undefined,
          { cause },
        );
      }
      const why = timeout.signal.aborted ? "timed out" : "failed before a complete answer arrived";
      throw new HostError("transient", `${request.method} ${url.pathname} ${why}`, undefined, {
        cause,
      });
    } finally {
      timer.cancel();
    }
  }
}

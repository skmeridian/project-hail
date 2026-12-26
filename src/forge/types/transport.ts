import type { ForgeIdentity, RepoRef } from "./domain.js";

/** HTTP methods the transport supports. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** One HTTP request to a forge. Exactly one of `url` (absolute) or `path` (relative to the instance base) is set. */
export interface HttpRequest {
  readonly method: HttpMethod;
  readonly url?: string;
  readonly path?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** A JSON-serialisable body, or a string sent as is. */
  readonly body?: unknown;
  /** Sends a conditional request; a 304 answer comes back with `notModified: true`. */
  readonly etag?: string;
  /** Which credential to use. Defaults to `bot`. */
  readonly identity?: ForgeIdentity;
  /** The repository the call concerns, for installation-scoped credentials. */
  readonly repo?: RepoRef;
  readonly signal?: AbortSignal;
  /**
   * Keep only the last this many bytes of the body, for text of unknown size
   * such as a job log. The rest is dropped while it arrives, the answer is
   * not parsed as JSON and never enters the response cache.
   */
  readonly tailBytes?: number;
  /**
   * Set on a write that must not wait for the end of a pause of writes, because
   * something goes wrong meanwhile. Only taking Hail's own entry out of a merge
   * queue is one. A pause of everything and a spent limit hold it back too.
   */
  readonly pastWritePause?: true;
  /**
   * Finds a rate limit in an answer that looks like a success, for an API that
   * reports one with status 200. It is then kept and shared like any other.
   */
  readonly limitIn?: (response: HttpResponse) => RateLimitFound | null;
}

/** A rate limit read from an answer. */
export interface RateLimitFound {
  readonly scope: "primary" | "secondary";
  readonly resetAt: Date;
}

/** The response to an {@link HttpRequest}. Header names are lower-case. */
export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** Parsed JSON body, or undefined when the body is empty or not JSON. */
  readonly json: unknown;
  readonly text: string;
  readonly notModified: boolean;
  /** True when `tailBytes` dropped the beginning of the body. */
  readonly truncated?: boolean;
}

/**
 * The HTTP boundary of every forge adapter. An error status is thrown as a
 * typed `HostError` (a rate limit as `RateLimited`); a response is returned
 * only for success and 304. The transport never logs a credential or a body.
 */
export interface HttpTransport {
  request(request: HttpRequest): Promise<HttpResponse>;
}

/** A credential for one request. */
export interface AccessToken {
  readonly value: string;
  /** How it is presented: `Authorization: Bearer`, `Authorization: token`, or HTTP basic with `username`. */
  readonly scheme: "bearer" | "token" | "basic";
  readonly username?: string;
  readonly expiresAt?: Date;
}

/**
 * Supplies credentials for one forge instance (app installation token, access
 * token, service principal). Tokens are cached with an expiry margin and are
 * never logged, returned in errors or handed to an agent.
 */
export interface TokenProvider {
  /** A token valid now for the repository and identity. */
  token(request: { repo?: RepoRef; identity?: ForgeIdentity }): Promise<AccessToken>;
  /** Drops a cached token after the forge rejected it. */
  invalidate(request: { repo?: RepoRef; identity?: ForgeIdentity }): void;
}

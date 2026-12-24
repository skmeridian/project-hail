/**
 * The framework-free ingest contract the serverless wrappers adapt to.
 *
 * These shapes mirror the `handleWebhook(request)` signature of the webhook
 * module. They are declared here, structurally, so the wrappers depend on
 * nothing but the shape: any function with this signature can be wrapped.
 */

/**
 * One inbound HTTP request, reduced to what webhook ingest needs.
 *
 * Invariant: `rawBody` holds the request bytes exactly as received. Signature
 * verification runs over these bytes before anything parses them, so an
 * adapter must never re-serialise, trim or re-encode the body.
 */
export interface WebhookRequest {
  /** Upper-case HTTP method, for example `POST`. */
  readonly method: string;
  /** Request path without the query string, for example `/webhook/github`. */
  readonly path: string;
  /** Request headers with lower-case names; repeated headers joined by the platform. */
  readonly headers: Readonly<Record<string, string>>;
  /** The request body bytes exactly as received. */
  readonly rawBody: Uint8Array;
}

/**
 * The response the ingest handler wants sent.
 *
 * Invariant: the adapter sends this status, these headers and this body
 * unchanged; it adds nothing that could leak internal detail.
 */
export interface WebhookResponse {
  /** HTTP status code. */
  readonly status: number;
  /** Response headers. */
  readonly headers: Readonly<Record<string, string>>;
  /** Response body, as text or as bytes. */
  readonly body: string | Uint8Array;
}

/**
 * The ingest entry point: verify, normalise, enqueue, answer.
 *
 * Invariant: it is stateless between calls, which is what lets the same
 * function run behind `node:http`, AWS Lambda or Azure Functions.
 */
export type HandleWebhook = (request: WebhookRequest) => Promise<WebhookResponse>;

/** Options shared by every serverless wrapper. */
export interface WrapperOptions {
  /**
   * A path prefix the platform adds in front of the route (an API stage name,
   * or the Azure Functions `api` route prefix). It is removed before the
   * request reaches the handler, so the handler sees the same paths on every
   * platform. Paths that do not carry the prefix pass through unchanged.
   */
  readonly stripPathPrefix?: string;
  /**
   * Largest accepted body in bytes. A larger body is answered with 413 and
   * never reaches the handler. Defaults to {@link DEFAULT_MAX_BODY_BYTES}.
   */
  readonly maxBodyBytes?: number;
  /**
   * Called when the handler throws or the wrapper meets an event it cannot
   * map. The caller decides how to log it; the HTTP response never carries
   * the error text.
   */
  readonly onError?: (error: unknown) => void;
}

/**
 * Default body cap for the wrappers: 25 MiB.
 *
 * Invariant: a wrapper never hands the handler an unbounded body.
 */
export const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;

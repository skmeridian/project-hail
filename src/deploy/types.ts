/**
 * Options shared by the serverless wrappers.
 *
 * The contract the wrappers adapt to (`WebhookRequest`, `WebhookResponse`,
 * `HandleWebhook`) is owned by the webhook module: see `src/webhook/types.ts`.
 */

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

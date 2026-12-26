import type { Clock, JobStore, Logger, ProcessedEventStore } from "../core/types.js";
import type { RepoRef, WebhookSource } from "../forge/types.js";

/**
 * An inbound HTTP request in framework-free form. Any host (a `node:http`
 * server, a serverless function, a container endpoint) converts its own
 * request into this and calls {@link HandleWebhook}.
 */
export interface WebhookRequest {
  readonly method: string;
  /** The URL path without the query string, such as `/webhook/github`. */
  readonly path: string;
  /**
   * Header names are lower-case. A header received more than once keeps every
   * value, joined with `, ` in arrival order; the adapter never drops one.
   */
  readonly headers: Readonly<Record<string, string>>;
  /** The body exactly as received. The signature is verified over these bytes before anything parses them. */
  readonly rawBody: Uint8Array;
}

/** The response the host sends back. Never contains a stack trace or a secret. */
export interface WebhookResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/**
 * The whole of webhook ingest: verify, parse, record the delivery and enqueue.
 * It makes no decision, calls no code host, keeps no state between calls and
 * touches no local file, so it can run in a serverless function.
 *
 * Statuses: 202 accepted, 200 duplicate, ignored event or repository not served, 400 malformed,
 * 401 failed verification, 404 unknown path or forge, 405 wrong method,
 * 413 body too large, 503 store unavailable (the sender retries).
 */
export type HandleWebhook = (request: WebhookRequest) => Promise<WebhookResponse>;

/**
 * What became of a delivery to a configured forge. `unverified`: its
 * signature did not match. `refused`: a wrong method or a body that is too
 * large. `unavailable`: it could not be stored, so the sender should retry.
 */
export type DeliveryResult =
  "accepted" | "duplicate" | "ignored" | "unverified" | "malformed" | "refused" | "unavailable";

/** What the handler is built from. */
export interface WebhookDeps {
  /** The webhook source for a forge id (the last path segment), or undefined when unknown. */
  sourceFor(forgeId: string): WebhookSource | undefined;
  /**
   * Whether events of this repository are taken in: it is configured, or its
   * immutable id is known, as that of a renamed repository is. Asked only
   * about a verified event. A throw is answered like a store that is down.
   */
  serves(repo: RepoRef): boolean | Promise<boolean>;
  readonly store: Pick<JobStore, "ingest">;
  /**
   * The record of object versions already taken in, shared with polling
   * ingest, so a comment that also arrives by a poll is enqueued once.
   */
  readonly processedEvents: ProcessedEventStore;
  /**
   * Called once per request that names a configured forge, for metrics only. A
   * request for any other path is not reported: whoever sends it chose the name.
   */
  readonly onDelivery?: (forgeId: string, result: DeliveryResult) => void;
  readonly log: Logger;
  readonly clock: Clock;
  /** Bodies larger than this are rejected with 413 before verification. */
  readonly maxBodyBytes: number;
}

/** Builds the handler from its dependencies. Implemented by the webhook module. */
export type CreateWebhookHandler = (deps: WebhookDeps) => HandleWebhook;

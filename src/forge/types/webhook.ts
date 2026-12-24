import type { JobKind, JsonObject, NewDelivery, NewJob } from "../../core/types.js";
import type { RepoRef } from "./domain.js";

/** Request headers with lower-case names. */
export type WebhookHeaders = Readonly<Record<string, string | undefined>>;

/**
 * The small set of fields kept from an event. Deliberately not the raw
 * payload: handlers re-read every fact they act on from the forge, so the
 * payload is a hint about what changed, never a source of truth.
 * Text fields (`body`, `author`, `label`, `ref`) are untrusted.
 */
export interface NormalisedPayload {
  readonly pr?: number;
  readonly headSha?: string;
  readonly headBranch?: string;
  readonly baseBranch?: string;
  readonly commentId?: string;
  readonly reviewId?: string;
  readonly reviewState?: string;
  /** Login of the account that caused the event. */
  readonly author?: string;
  readonly body?: string;
  readonly label?: string;
  readonly ref?: string;
  readonly sha?: string;
  readonly checkName?: string;
  readonly conclusion?: string;
  readonly merged?: boolean;
}

/**
 * A forge event in forge-neutral form. Webhook adapters and the polling
 * ingest both produce it, with the same dedupe keys, so a webhook and a poll
 * that observe the same change enqueue one job, not two.
 */
export interface NormalisedEvent {
  /** Unique per delivery across the installation (prefixed with the forge id on a non-default forge). */
  readonly deliveryId: string;
  /** The forge's native event name, for diagnosis. */
  readonly event: string;
  readonly action: string | null;
  readonly kind: JobKind;
  readonly repo: RepoRef;
  /** The pull request's thread key, or null for a repository-level event. */
  readonly threadKey: string | null;
  /** Always set: `threadKey` when there is one, otherwise the repository key. Becomes the job's `threadKey` column. */
  readonly concurrencyKey: string;
  /**
   * `<concurrencyKey>:<kind>[:<discriminator>]`. State-shaped events (a push,
   * a new head) carry no discriminator so the newest wins; discrete events
   * (a comment, a review) include their id.
   */
  readonly dedupeKey: string;
  readonly payload: NormalisedPayload;
}

/**
 * Webhook authentication and normalisation for one forge instance.
 *
 * The order is fixed: `verify` over the raw bytes first, `parse` only after
 * it returned true. An unverified body is never parsed.
 */
export interface WebhookSource {
  /** True only when the request is authentic. Uses a constant-time comparison. Never throws. */
  verify(rawBody: Uint8Array, headers: WebhookHeaders): boolean;
  /**
   * Normalises a verified request. Returns null for an event Hail does not
   * act on. Throws `HostError("validation")` for a body that is not what the
   * forge would send.
   */
  parse(rawBody: Uint8Array, headers: WebhookHeaders): NormalisedEvent | null;
}

/** The delivery row for an event. */
export function deliveryOf(event: NormalisedEvent): NewDelivery {
  return {
    deliveryId: event.deliveryId,
    event: event.event,
    action: event.action,
    repo: event.repo.slug,
    payload: payloadOf(event),
  };
}

/**
 * The job for an event. The one place an event becomes a job, so webhook
 * ingest and polling ingest cannot drift apart.
 */
export function jobOf(event: NormalisedEvent): NewJob {
  return {
    kind: event.kind,
    dedupeKey: event.dedupeKey,
    threadKey: event.concurrencyKey,
    payload: payloadOf(event),
    deliveryId: event.deliveryId,
  };
}

function payloadOf(event: NormalisedEvent): JsonObject {
  const entries = Object.entries(event.payload).filter(
    (entry): entry is [string, string | number | boolean] => entry[1] !== undefined,
  );
  return {
    ...Object.fromEntries(entries),
    forgeId: event.repo.forgeId,
    repo: event.repo.slug,
    action: event.action,
  };
}

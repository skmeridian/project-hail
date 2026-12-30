import type { JobKind, JsonObject, NewDelivery, NewJob } from "../../core/types.js";
import type { RepoRef } from "./domain.js";

/**
 * Request headers with lower-case names. A header sent more than once is
 * never collapsed to its first or last value: the host adapter joins the
 * values with `, ` in arrival order (the standard combined form), so a
 * duplicated signature or delivery header stays visible and
 * {@link singleHeader} refuses it.
 */
export type WebhookHeaders = Readonly<Record<string, string | undefined>>;

/** Delivery fields needed to check whether GitHub reached the webhook. */
export interface RecentDelivery {
  readonly id: string;
  readonly guid: string;
  readonly deliveredAt: string;
  readonly redelivery: boolean;
  readonly duration: number;
  readonly status: string;
  readonly statusCode: number;
  readonly event: string;
  readonly action: string | null;
}

/**
 * Reads a header that must occur exactly once (a signature, a delivery id, an
 * event name). Returns null when it is absent, empty or was sent more than
 * once. Fail closed: with two signature headers there is no safe choice of
 * which one to verify.
 */
export function singleHeader(headers: WebhookHeaders, name: string): string | null {
  const value = headers[name.toLowerCase()];
  if (value === undefined || value === "" || value.includes(",")) return null;
  return value;
}

/**
 * A value copied from an event payload. The alias changes nothing for the
 * compiler; it marks the field for readers and for the repository's
 * hint-usage test (`test/contracts/hints.test.ts`), which fails when decision
 * code reads a hint field of a job payload.
 *
 * A hint may be used to do LESS (skip an event the bot caused, pick which
 * comment to re-read) and to route. It is never a fact: who wrote something
 * and what they wrote are read from the forge, by id, before any decision.
 */
export type Hint<T> = T;

/** The payload fields that are hints about a person or their words; see {@link Hint}. */
export const HINT_FIELDS = ["author", "authorId", "body"] as const;

/**
 * The small set of fields kept from an event. Deliberately not the raw
 * payload: handlers re-read every fact they act on from the forge, so the
 * payload is a hint about what changed, never a source of truth.
 * Text fields (`body`, `author`, `label`, `ref`) are untrusted.
 *
 * `author` and `body` are typed {@link Hint}: an event can be replayed,
 * delayed, edited since, or (on a forge whose webhook does not authenticate
 * the body, see `webhookAuthenticatesBody`) written by anyone. A handler that
 * needs the author or the text re-reads the comment, review or pull request
 * by its id and uses what the forge returns.
 */
export interface NormalisedPayload {
  readonly pr?: number;
  /** The key the queue knows the repository by. Set for an issue, whose own key holds the permanent id. */
  readonly repoKey?: string;
  /** Issue number, when the event is about an issue rather than a pull request. */
  readonly issue?: number;
  readonly headSha?: string;
  readonly headBranch?: string;
  readonly baseBranch?: string;
  readonly commentId?: string;
  readonly reviewId?: string;
  readonly reviewState?: string;
  /** Login of the account that caused the event. A hint: never the basis of a trust decision. */
  readonly author?: Hint<string>;
  /**
   * Stable account id of that account (`Actor.id`), when the forge reports
   * one. A hint like `author`. Webhook adapters and the polling ingest both
   * set it, so the self-event guard can compare accounts by id.
   */
  readonly authorId?: Hint<string>;
  /**
   * Version of the comment or review the event reports: the object's
   * last-modified time as the forge states it (a comment's update time, or
   * its creation time when it was never edited), and for a review its
   * state, its submission time and a digest of its text, built by
   * `reviewEditVersion`, because dismissing or editing a review does not
   * change the time.
   * Webhook adapters and the polling ingest take it from the same
   * forge fields, so one edit of one object has one version however it
   * arrived, and ingest takes each version in once. Absent: the event is
   * ingested without that check.
   */
  readonly editVersion?: string;
  /** Text of the comment or review. A hint: re-read it by `commentId` or `reviewId` before use. */
  readonly body?: Hint<string>;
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
   * `<concurrencyKey>:<kind>[:<discriminator>]`. State-shaped events carry
   * no event id, so the newest wins: a new head has no discriminator, and a
   * push is keyed by the ref it moved (`<repoKey>:push:<ref>`). Discrete
   * events (a comment, a review) include their id.
   */
  readonly dedupeKey: string;
  readonly payload: NormalisedPayload;
}

export interface RecentDeliveries {
  /** Newest first. */
  readonly items: readonly RecentDelivery[];
  /** There are older ones that were not read. */
  readonly cutOff: boolean;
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
  /** GitHub App deliveries; absent for other credentials or code hosts. */
  recentDeliveries?(): Promise<RecentDeliveries>;
}

/** The delivery row for an event. Keeps the forge id: delivery identity is `(forgeId, deliveryId)`. */
export function deliveryOf(event: NormalisedEvent): NewDelivery {
  return {
    deliveryId: event.deliveryId,
    event: event.event,
    action: event.action,
    repo: event.repo.slug,
    payload: payloadOf(event),
    forgeId: event.repo.forgeId,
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

/** The effect kind under which a command's execution is recorded; see {@link commandEffectKey}. */
export const COMMAND_EFFECT_KIND = "command";

/**
 * The effect key of the command a comment carries: one per comment id.
 *
 * A comment can reach the queue more than once: by webhook and by polling
 * (their delivery ids differ, and the dedupe key only collapses jobs that
 * are still queued), by a redelivery, or again when it is edited. The
 * command handler records `(threadKey, COMMAND_EFFECT_KIND, this key)` in
 * the effect store before acting and does nothing when it is already
 * there, so one comment runs its command once however it arrived.
 *
 * The key holds the comment id only. The thread key of the job, which both
 * ingest paths build the same way, scopes it to the forge and repository.
 */
export function commandEffectKey(commentId: string): string {
  return `comment:${commentId}`;
}

function payloadOf(event: NormalisedEvent): JsonObject {
  const entries = Object.entries(event.payload).filter(
    (entry): entry is [string, string | number | boolean] => entry[1] !== undefined,
  );
  const commentId = event.payload.commentId;
  // Set here, the one place an event becomes a payload, so no ingest path can leave it out.
  const command =
    event.kind === "comment" && commentId !== undefined && commentId !== ""
      ? { commandKey: commandEffectKey(commentId) }
      : {};
  return {
    ...Object.fromEntries(entries),
    ...command,
    forgeId: event.repo.forgeId,
    repo: event.repo.slug,
    action: event.action,
  };
}

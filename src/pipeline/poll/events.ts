import type { JobKind } from "../../core/types.js";
import { threadKeyFor } from "../../forge/types.js";
import type { NormalisedEvent, NormalisedPayload, PrRef } from "../../forge/types.js";
import { formatDedupeKey } from "../../util/threadKey.js";

/** The native event name recorded for every synthesised event. */
export const POLL_EVENT = "poll";

/** What distinguishes one synthesised event. */
export interface PollEventSpec {
  readonly kind: JobKind;
  readonly action: string;
  /**
   * The id of a discrete event (a comment, a review); omitted for
   * state-shaped events so the newest one replaces a queued one.
   */
  readonly discriminator?: string;
  /**
   * Identifies the observed change within the dedupe key, so that observing
   * the same change twice (two hosts, or a retry after a failed cursor write)
   * yields the same delivery id and is recorded once.
   */
  readonly pin: string;
  readonly payload: NormalisedPayload;
}

/**
 * Builds the event for a change observed by polling. This is the only place
 * polling forms keys.
 *
 * The dedupe key is `<threadKey>:<kind>[:<id>]`, the format webhook adapters
 * use for the same change, so a webhook and a poll that both observe it
 * collapse into one queued job. The delivery id is
 * `poll:<dedupeKey>:<pin>`, prefixed with the forge id on a non-default
 * forge.
 *
 * Returns null when the discriminator cannot be part of a key (empty or
 * containing whitespace); the caller counts it as skipped.
 */
export function pollEvent(
  pr: PrRef,
  defaultForgeId: string,
  spec: PollEventSpec,
): NormalisedEvent | null {
  if (spec.discriminator !== undefined && !/^\S+$/u.test(spec.discriminator)) return null;
  const threadKey = threadKeyFor(pr, defaultForgeId);
  const dedupeKey = formatDedupeKey(threadKey, spec.kind, spec.discriminator);
  const local = `poll:${dedupeKey}:${encodeURIComponent(spec.pin)}`;
  return {
    deliveryId: pr.repo.forgeId === defaultForgeId ? local : `${pr.repo.forgeId}:${local}`,
    event: POLL_EVENT,
    action: spec.action,
    kind: spec.kind,
    repo: pr.repo,
    threadKey,
    concurrencyKey: threadKey,
    dedupeKey,
    payload: { pr: pr.number, ...spec.payload },
  };
}

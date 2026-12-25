import type { ClaimedJob, Job, JobKind, Outcome } from "./types.js";

/**
 * Event kinds that the bot's own writes produce: it comments, reviews, edits
 * labels and the description, and pushes. Opening, closing and reopening a
 * pull request and check results are left out on purpose; composition code
 * passes its own list when an installation needs a different one.
 */
export const SELF_WRITE_EVENT_KINDS: readonly JobKind[] = [
  "comment",
  "review",
  "pr.labeled",
  "pr.unlabeled",
  "pr.edited",
  "pr.synchronize",
  "push",
];

/** Reason code of the outcome a self-caused event ends with. */
export const SELF_EVENT_REASON = "self-event";

/** Reason code of the outcome an event ends with when its author is named but not identified by id. */
export const AUTHOR_UNIDENTIFIED_REASON = "author-unidentified";

/** Reason code of the failure when the bot's own account id is not configured. */
export const SELF_IDENTITY_MISSING_REASON = "self-identity-missing";

/**
 * The bot's own accounts on the code host, by stable account id (`Actor.id`).
 * Logins are deliberately absent: a login can be renamed, or registered again
 * by someone else, and one app account is spelt differently by different APIs.
 */
export interface SelfIdentity {
  /** Stable account ids of every account the bot writes under. At least one is required. */
  readonly accountIds: readonly string[];
}

/**
 * What the self-event guard can say about one job.
 *
 * - `not-applicable`: the job is not an event the bot's writes produce.
 * - `self`: the event's account id is one of the bot's.
 * - `other`: the event carries another account id, or names no account at
 *   all (a polled label or head change has no actor to report).
 * - `unidentified`: the event names an account by login but carries no
 *   account id, so nobody can tell whether the bot caused it.
 * - `identity-missing`: no account id of the bot is configured.
 */
export type EventAuthorship =
  "not-applicable" | "self" | "other" | "unidentified" | "identity-missing";

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/**
 * Classifies who caused an event job, by stable account id only. Pure.
 *
 * The event's account id is a hint taken from the payload, used here only to
 * do LESS: a forged id can make an event be ignored, never make work start.
 * The login in the payload is never compared with anything.
 */
export function eventAuthorship(
  job: Pick<Job, "kind" | "payload">,
  self: SelfIdentity,
  kinds: readonly JobKind[] = SELF_WRITE_EVENT_KINDS,
): EventAuthorship {
  if (!kinds.includes(job.kind)) return "not-applicable";
  const ids = self.accountIds.filter(nonEmpty);
  if (ids.length === 0) return "identity-missing";
  const authorId = job.payload["authorId"];
  if (nonEmpty(authorId)) return ids.includes(authorId) ? "self" : "other";
  return nonEmpty(job.payload["author"]) ? "unidentified" : "other";
}

/**
 * True when the job is an event caused by one of the bot's own accounts:
 * its account id is one of the bot's. Pure. An event without an account id
 * is never recognised as the bot's here; {@link selfEventPreflight} decides
 * what happens to it.
 */
export function isSelfCaused(
  job: Pick<Job, "kind" | "payload">,
  self: SelfIdentity,
  kinds: readonly JobKind[] = SELF_WRITE_EVENT_KINDS,
): boolean {
  return eventAuthorship(job, self, kinds) === "self";
}

/**
 * Builds the worker preflight that ends self-caused events as `ignored`
 * before any handler runs. This is what keeps the bot's own label, comment
 * and push from starting work by themselves: the step after a bot write is
 * enqueued explicitly with the write, never rediscovered from its echo.
 *
 * It fails closed where it cannot tell:
 * - with no bot account id configured, every event the bot could have caused
 *   ends `failed` (`self-identity-missing`), so a missing setting is loud and
 *   starts nothing;
 * - an event that names an account by login without an account id ends
 *   `ignored` (`author-unidentified`): it may be the bot's own echo, and an
 *   account that cannot be identified starts no work.
 */
export function selfEventPreflight(
  self: () => SelfIdentity,
  kinds: readonly JobKind[] = SELF_WRITE_EVENT_KINDS,
): (claimed: ClaimedJob) => Outcome | null {
  return (claimed) => {
    switch (eventAuthorship(claimed.job, self(), kinds)) {
      case "self":
        return {
          kind: "ignored",
          summary: "the event was caused by the bot's own write",
          reason: SELF_EVENT_REASON,
        };
      case "unidentified":
        return {
          kind: "ignored",
          summary: "the event names an account without a stable account id",
          reason: AUTHOR_UNIDENTIFIED_REASON,
        };
      case "identity-missing":
        return {
          kind: "failed",
          summary: "the bot's account id is not configured, so its own events cannot be recognised",
          reason: SELF_IDENTITY_MISSING_REASON,
        };
      default:
        return null;
    }
  };
}

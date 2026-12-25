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

/** The bot's own accounts on the code host. */
export interface SelfIdentity {
  /** Logins, with or without a `[bot]` suffix, in any case. */
  readonly logins: readonly string[];
  /** Stable account ids (`Actor.id`). When any are known, an event that carries an id is judged by id alone. */
  readonly accountIds?: readonly string[];
}

/**
 * A login reduced to what identifies the account: lower case, without the
 * `[bot]` suffix. The same app account is reported as `name[bot]` by one API
 * and as `name` by another, so an exact comparison would miss the bot's own
 * events on one of the two ingest paths.
 */
export function foldLogin(login: string): string {
  const folded = login.trim().toLowerCase();
  return folded.endsWith(BOT_SUFFIX) ? folded.slice(0, -BOT_SUFFIX.length) : folded;
}

const BOT_SUFFIX = "[bot]";

/**
 * True when the job is an event caused by one of the bot's own accounts. Pure.
 *
 * - When the event carries an account id and the bot's ids are known, the id
 *   decides, both ways: a login can be renamed or reused, an id cannot.
 * - Otherwise logins are compared after {@link foldLogin}.
 *
 * The event's author and account id are hints taken from the payload, used
 * here only to do LESS: a forged author can make an event be ignored, never
 * make work start. An event with neither is not self-caused.
 */
export function isSelfCaused(
  job: Pick<Job, "kind" | "payload">,
  self: SelfIdentity | readonly string[],
  kinds: readonly JobKind[] = SELF_WRITE_EVENT_KINDS,
): boolean {
  if (!kinds.includes(job.kind)) return false;
  const identity: SelfIdentity = "logins" in self ? self : { logins: self };
  const ids = (identity.accountIds ?? []).filter((id) => id !== "");
  const authorId = job.payload["authorId"];
  if (typeof authorId === "string" && authorId !== "" && ids.length > 0) {
    return ids.includes(authorId);
  }
  const author = job.payload["author"];
  if (typeof author !== "string") return false;
  const wanted = foldLogin(author);
  if (wanted === "") return false;
  return identity.logins.some((login) => foldLogin(login) === wanted);
}

/**
 * Builds the worker preflight that ends self-caused events as `ignored`
 * before any handler runs. This is what keeps the bot's own label, comment
 * and push from starting work by themselves: the step after a bot write is
 * enqueued explicitly with the write, never rediscovered from its echo.
 */
export function selfEventPreflight(
  selfLogins: () => SelfIdentity | readonly string[],
  kinds: readonly JobKind[] = SELF_WRITE_EVENT_KINDS,
): (claimed: ClaimedJob) => Outcome | null {
  return (claimed) =>
    isSelfCaused(claimed.job, selfLogins(), kinds)
      ? {
          kind: "ignored",
          summary: "the event was caused by the bot's own write",
          reason: SELF_EVENT_REASON,
        }
      : null;
}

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

/**
 * True when the job is an event caused by one of the bot's own accounts.
 * Pure. The comparison ignores case because code hosts treat logins that way.
 *
 * The event's author is a hint taken from the payload, and it is used here
 * only to do LESS: a forged author can make an event be ignored, never make
 * work start. An event with no author is not self-caused.
 */
export function isSelfCaused(
  job: Pick<Job, "kind" | "payload">,
  selfLogins: readonly string[],
  kinds: readonly JobKind[] = SELF_WRITE_EVENT_KINDS,
): boolean {
  if (!kinds.includes(job.kind)) return false;
  const author = job.payload["author"];
  if (typeof author !== "string" || author === "") return false;
  const wanted = author.toLowerCase();
  return selfLogins.some((login) => login !== "" && login.toLowerCase() === wanted);
}

/**
 * Builds the worker preflight that ends self-caused events as `ignored`
 * before any handler runs. This is what keeps the bot's own label, comment
 * and push from starting work by themselves: the step after a bot write is
 * enqueued explicitly with the write, never rediscovered from its echo.
 */
export function selfEventPreflight(
  selfLogins: () => readonly string[],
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

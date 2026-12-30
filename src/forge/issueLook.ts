import type { JobKind } from "../core/types.js";
import { formatDedupeKey, formatIssueThreadKey } from "../util/threadKey.js";
import { threadKeyFor } from "./types.js";
import type { NormalisedEvent, RepoRef } from "./types.js";

/**
 * One look at one issue. The same event from a webhook and from polling,
 * with one dedupe key, so the two paths cannot queue two jobs.
 *
 * It is queued whatever the repository builds. The handler reads the
 * configuration first and asks the code host nothing where building is off.
 *
 * GitHub numbers issues and pull requests in one sequence, so `slug#n` is
 * one object. A host that numbers them apart must not reuse a pull request's
 * key for an issue.
 */
export const BUILD_LOOK_KIND = "run.build-look" as const satisfies JobKind;

export class MissingIssueRepositoryId extends Error {
  constructor() {
    super("issue repository id is missing");
    this.name = "MissingIssueRepositoryId";
  }
}

export interface IssueLookInput {
  readonly deliveryId: string;
  readonly event: string;
  readonly action: string;
  readonly repo: RepoRef;
  readonly defaultForgeId: string;
  readonly issue: number;
  /** Set only for a label action, and only when the host named the label. */
  readonly label?: string;
}

/** The job an issue wake-up becomes. */
export function issueLookEvent(input: IssueLookInput): NormalisedEvent {
  // The row must follow the repository through a rename. A slug cannot stand
  // in for a missing immutable id, so an unidentifiable issue is unreadable.
  if (input.repo.id === undefined || input.repo.id === "") throw new MissingIssueRepositoryId();
  if (!Number.isSafeInteger(input.issue) || input.issue <= 0) {
    throw new TypeError("issue number must be a positive integer");
  }
  const threadKey = formatIssueThreadKey(input.repo.forgeId, input.repo.id, input.issue);
  return {
    deliveryId: input.deliveryId,
    event: input.event,
    action: input.action,
    kind: BUILD_LOOK_KIND,
    repo: input.repo,
    threadKey,
    concurrencyKey: threadKey,
    dedupeKey: formatDedupeKey(threadKey, BUILD_LOOK_KIND),
    payload: {
      issue: input.issue,
      // The key the queue knows this repository by, the same as its pull requests have.
      repoKey: threadKeyFor({ repo: input.repo, number: 1 }, input.defaultForgeId).replace(
        "#1",
        "",
      ),
      ...(input.label === undefined ? {} : { label: input.label }),
    },
  };
}

/** Reads which people's "Request changes" reviews stand, for the gate and for the command that clears one. */
import { isBotIdentity } from "../../authz/roles.js";
import type { ReviewDismissal } from "../../forge/types.js";
import { isPersonsReview, requestCounts, standingReviews } from "../gate/changeRequests.js";
import type { ChangeRequest, StandingRequests } from "../gate/changeRequests.js";
import { accountRole } from "./accountRole.js";
import type { KeptRoles } from "./accountRole.js";
import { accountOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone } from "./effect.js";

/** The effect kind of a review an authorised person cleared by command. Key: the review id. */
export const REVIEW_CLEARED_EFFECT = "review-cleared";

/**
 * The reviews by people that request changes and still stand on the pull
 * request, read fresh.
 *
 * Invariants: every review is judged by account id. One by an account that the
 * installation lists as a bot is no person's, like one the code host marks.
 * Who dismissed a review is asked of the code host, and where that cannot be
 * told the request stands. A read that fails throws; it is never "no request".
 * Whose request counts is decided in one place, `requestCounts`; the others
 * are returned apart, as `uncounted`.
 *
 * @param kept For a regular look at the merge queue: which entry it is about.
 */
export async function readChangeRequests(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  kept?: KeptRoles,
): Promise<StandingRequests> {
  const { host, pr } = scope;
  const selfIds = deps.self(scope.repo.forgeId).accountIds;
  const { sources } = scope.settings.authz;
  const reviews = (await host.reviews.list(pr)).filter(
    (review) =>
      isPersonsReview(review, selfIds) && !isBotIdentity(accountOf(review.author), sources),
  );
  const asked = reviews.filter(
    ({ state }) => state === "dismissed" || state === "changes_requested",
  );
  if (asked.length === 0) return { standing: [], uncounted: [] };

  const dismissals = asked.some(({ state }) => state === "dismissed")
    ? ((await host.reviews.dismissals?.(pr)) ?? [])
    : [];
  const authorised = new Set<ReviewDismissal>();
  for (const dismissal of dismissals) {
    if (dismissal.stale || dismissal.by === null || dismissal.by.isBot === true) continue;
    const { by: actor, reviewId } = dismissal;
    const { mayLift } = await accountRole(deps, scope, { actor, reviewId, kept });
    if (mayLift) authorised.add(dismissal);
  }
  const cleared = new Set<string>();
  for (const { id } of asked) {
    if (await isDone(deps, scope, { threadKey, kind: REVIEW_CLEARED_EFFECT, key: id }))
      cleared.add(id);
  }
  const made = standingReviews({ reviews, dismissals, cleared, selfIds, authorised });
  const standing: ChangeRequest[] = [];
  const uncounted: ChangeRequest[] = [];
  for (const { id: reviewId, author, submittedAt } of made) {
    const accountId = author.id ?? null;
    const read = await accountRole(deps, scope, { actor: author, reviewId, kept });
    const role = { ...read, writes: read.writes ?? "unread" };
    const counts = requestCounts(role, scope.settings.requestsFrom);
    (counts ? standing : uncounted).push({ reviewId, accountId, submittedAt, ...role });
  }
  return { standing, uncounted };
}

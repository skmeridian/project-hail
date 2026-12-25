/** Reads which people's "Request changes" reviews stand, for the gate and for the command that clears one. */
import type { Review, ReviewDismissal } from "../../forge/types.js";
import { isPersonsReview, requestCounts, standingReviews } from "../gate/changeRequests.js";
import type { ChangeRequest } from "../gate/changeRequests.js";
import { accountRole } from "./accountRole.js";
import type { AccountRole, KeptRoles } from "./accountRole.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone } from "./effect.js";

/** The effect kind of a review an authorised person cleared by command. Key: the review id. */
export const REVIEW_CLEARED_EFFECT = "review-cleared";

/**
 * The reviews by people that request changes and still stand on the pull
 * request, read fresh.
 *
 * Invariants: every review is judged by account id. Who dismissed one is asked
 * of the code host, and where that cannot be told the request stands. A read
 * that fails throws; it is never "no request". Whose request counts is decided
 * in one place, `requestCounts`.
 *
 * @param kept For a regular look at the merge queue: which entry it is about.
 */
export async function readChangeRequests(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  kept?: KeptRoles,
): Promise<ChangeRequest[]> {
  const standing = await readStanding(deps, scope, threadKey, kept);
  return standing
    .filter(({ role }) => requestCounts(role))
    .map(({ review: { id, author, submittedAt }, role }) => ({
      ...{ reviewId: id, accountId: author.id ?? null, submittedAt },
      ...role,
    }));
}

/**
 * The standing requests of trusted accounts, with their text, for the fixer.
 *
 * Invariant: the opposite of blocking. Only an account that is known to have
 * the right to use the fix command counts; one whose role could not be read
 * is a stranger here.
 */
export async function readTrustedRequests(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
): Promise<Review[]> {
  const standing = await readStanding(deps, scope, threadKey);
  return standing.filter(({ role }) => role.trusted).map(({ review }) => review);
}

/** Every request that stands, with what is known about the role of who made it. */
async function readStanding(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  kept?: KeptRoles,
): Promise<{ readonly review: Review; readonly role: AccountRole }[]> {
  const { host, pr } = scope;
  const selfIds = deps.self(scope.repo.forgeId).accountIds;
  const reviews = (await host.reviews.list(pr)).filter((review) =>
    isPersonsReview(review, selfIds),
  );
  const asked = reviews.filter(
    ({ state }) => state === "dismissed" || state === "changes_requested",
  );
  if (asked.length === 0) return [];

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
  const standing = standingReviews({ reviews, dismissals, cleared, selfIds, authorised });
  const out: { review: Review; role: AccountRole }[] = [];
  for (const review of standing) {
    const { author: actor, id: reviewId } = review;
    out.push({ review, role: await accountRole(deps, scope, { actor, reviewId, kept }) });
  }
  return out;
}

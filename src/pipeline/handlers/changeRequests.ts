/** Reads which people's "Request changes" reviews stand, for the gate and for the command that clears one. */
import { isBotIdentity } from "../../authz/roles.js";
import type { Review, ReviewDismissal } from "../../forge/types.js";
import {
  countsUnread,
  isPersonsReview,
  requestCounts,
  standingReviews,
} from "../gate/changeRequests.js";
import type { ChangeRequest, StandingRequests } from "../gate/changeRequests.js";
import { accountRole } from "./accountRole.js";
import type { AccountRole, KeptRoles } from "./accountRole.js";
import { accountOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone } from "./effect.js";

/** The effect kind of a review an authorised person cleared by command. Key: the review id. */
export const REVIEW_CLEARED_EFFECT = "review-cleared";

/** One request that stands, with what is known about the role of who made it. */
interface StandingReview {
  readonly review: Review;
  readonly role: AccountRole;
  /** What kept Hail from knowing whether the review was dismissed, when that may pass. */
  readonly undecided: Error | undefined;
}

/**
 * The reviews by people that request changes and still stand on the pull
 * request, read fresh.
 *
 * Invariants: every review is judged by account id. One by an account that the
 * installation lists as a bot is no person's, like one the code host marks.
 * Who dismissed a review is asked of the code host, and where that cannot be
 * told the request stands. A read that fails throws; it is never "no request".
 */
async function readStanding(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  kept?: KeptRoles,
): Promise<StandingReview[]> {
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
  if (asked.length === 0) return [];

  const dismissals = asked.some(({ state }) => state === "dismissed")
    ? ((await host.reviews.dismissals?.(pr)) ?? [])
    : [];
  const authorised = new Set<ReviewDismissal>();
  /** By review id: what kept Hail from knowing whether its dismissal counts. */
  const undecided = new Map<string, Error>();
  for (const dismissal of dismissals) {
    if (dismissal.stale || dismissal.by === null || dismissal.by.isBot === true) continue;
    const { by: actor, reviewId } = dismissal;
    const { mayLift, failure } = await accountRole(deps, scope, { actor, reviewId, kept });
    if (mayLift) authorised.add(dismissal);
    else if (failure !== undefined) undecided.set(reviewId, failure);
  }
  const cleared = new Set<string>();
  for (const { id } of asked) {
    if (await isDone(deps, scope, { threadKey, kind: REVIEW_CLEARED_EFFECT, key: id }))
      cleared.add(id);
  }
  const made = standingReviews({ reviews, dismissals, cleared, selfIds, authorised });
  const out: StandingReview[] = [];
  for (const review of standingReviews({ reviews, dismissals, cleared, selfIds, authorised })) {
    const { author: actor, id: reviewId } = review;
    const role = await accountRole(deps, scope, { actor, reviewId, kept });
    out.push({ review, role, undecided: undecided.get(reviewId) });
  }
  return out;
}

/**
 * The requests that stand, sorted by whether they count. Whose request counts
 * is decided in one place, `requestCounts`; the others are returned apart, as
 * `uncounted`. When every request that counts does so only because of a
 * failure that may pass, while the role of its author or of who dismissed it
 * was read, that failure is in `failure`.
 *
 * @param kept For a regular look at the merge queue: which entry it is about.
 */
export async function findChangeRequests(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
  kept?: KeptRoles,
): Promise<StandingRequests & { readonly failure?: Error }> {
  const standing: ChangeRequest[] = [];
  const uncounted: ChangeRequest[] = [];
  const failures: Error[] = [];
  const from = scope.settings.requestsFrom;
  for (const { review, role: read, undecided } of await readStanding(
    deps,
    scope,
    threadKey,
    kept,
  )) {
    const { id: reviewId, author, submittedAt } = review;
    const { failure, ...known } = read;
    const role = { ...known, writes: known.writes ?? "unread" };
    const counts = requestCounts(role, from);
    const request = { reviewId, accountId: author.id ?? null, submittedAt, ...role };
    (counts ? standing : uncounted).push(request);
    const cause = (countsUnread(role, from) ? failure : undefined) ?? undecided;
    if (counts && cause !== undefined) failures.push(cause);
  }
  const [failure] = failures;
  const unsure = failure !== undefined && failures.length === standing.length;
  return { standing, uncounted, ...(unsure ? { failure } : {}) };
}

/**
 * The standing requests of trusted accounts, with their text, for the fixer.
 *
 * Invariants: the opposite of blocking. Only an account that is known to have
 * the right to use the fix command counts; one whose role could not be read
 * is a stranger here. When the read may succeed later it throws, so the round
 * waits for it and does not start without the request.
 */
export async function readTrustedRequests(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
): Promise<Review[]> {
  const trusted: Review[] = [];
  for (const { review, role, undecided } of await readStanding(deps, scope, threadKey)) {
    const failure = role.trusted ? undecided : role.unread ? role.failure : undefined;
    if (failure !== undefined) throw failure;
    if (role.trusted) trusted.push(review);
  }
  return trusted;
}

/**
 * {@link findChangeRequests} for the gate, the merge and the merge queue.
 *
 * Invariant: a failure that may pass throws, as every failed read does, so the
 * caller reads again. It is never taken for a request a person has to settle.
 */
export async function readChangeRequests(
  ...args: Parameters<typeof findChangeRequests>
): Promise<StandingRequests> {
  const { standing, uncounted, failure } = await findChangeRequests(...args);
  if (failure !== undefined) throw failure;
  return { standing, uncounted };
}

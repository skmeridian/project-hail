/** Reads which people's "Request changes" reviews stand, for the gate and for the command that clears one. */
import { authorize } from "../../authz/matrix.js";
import { readRole } from "../../authz/roleReader.js";
import { isBotIdentity } from "../../authz/roles.js";
import type { Action } from "../../authz/types.js";
import type { Actor, ReviewDismissal } from "../../forge/types.js";
import { isPersonsReview, standingReviews } from "../gate/changeRequests.js";
import type { ChangeRequest } from "../gate/changeRequests.js";
import { accountOf } from "./common.js";
import type { Scope } from "./common.js";
import type { HandlerDeps } from "./deps.js";
import { isDone } from "./effect.js";

/** The effect kind of a review an authorised person cleared by command. Key: the review id. */
export const REVIEW_CLEARED_EFFECT = "review-cleared";

interface Standing {
  readonly may: (action: Action) => boolean;
  readonly noWriteAccess: boolean;
}

/** What an account may do, by its id and read now. An account without an id may do nothing. */
async function standingOf(deps: HandlerDeps, scope: Scope, actor: Actor): Promise<Standing> {
  const { sources, matrix } = scope.settings.authz;
  const { facts, resolution } = await readRole(scope.permissions, sources, {
    actor: accountOf(actor),
    repo: scope.repo,
  });
  const level = facts.forgePermission;
  return {
    may: (action) => authorize(action, resolution.role, matrix).allowed,
    noWriteAccess: level?.ok === true && ["none", "read", "triage"].includes(level.value),
  };
}

/**
 * The reviews by people that request changes and still stand on the pull
 * request, read fresh.
 *
 * Invariants: every review is judged by account id. Who dismissed one is asked
 * of the code host, and where that cannot be told the request stands. A read
 * that fails throws; it is never "no request".
 */
export async function readChangeRequests(
  deps: HandlerDeps,
  scope: Scope,
  threadKey: string,
): Promise<ChangeRequest[]> {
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
  const known = new Map<string, Standing>();
  const roleOf = async (actor: Actor): Promise<Standing> => {
    const id = actor.id ?? "";
    const standing = known.get(id) ?? (await standingOf(deps, scope, actor));
    known.set(id, standing);
    return standing;
  };
  const authorised = new Set<ReviewDismissal>();
  for (const dismissal of dismissals) {
    if (dismissal.stale || dismissal.by === null || dismissal.by.isBot === true) continue;
    if ((await roleOf(dismissal.by)).may("unhold")) authorised.add(dismissal);
  }
  const cleared = new Set<string>();
  for (const { id } of asked) {
    if (await isDone(deps, scope, { threadKey, kind: REVIEW_CLEARED_EFFECT, key: id }))
      cleared.add(id);
  }
  const standing = standingReviews({ reviews, dismissals, cleared, selfIds, authorised });
  const out: ChangeRequest[] = [];
  for (const { id: reviewId, author } of standing) {
    const accountId = author.id ?? null;
    const { may, noWriteAccess } = await roleOf(author);
    out.push({ reviewId, accountId, trusted: may("command.fix"), noWriteAccess });
  }
  return out;
}

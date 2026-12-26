import type { Review, ReviewDismissal } from "../../forge/types.js";

/** What is known about the role of a reviewer. */
export interface ReviewerRole {
  /** True when a source of roles could not be read, so the account may be more than this says. */
  readonly unread: boolean;
  /** Whether the account may start the fixer, so whether it is on the trusted side. */
  readonly trusted: boolean;
  /** True only when the code host said that the account cannot write to the repository. */
  readonly noWriteAccess: boolean;
}

/** One review by a person that asks for changes and still blocks the merge. */
export interface ChangeRequest extends ReviewerRole {
  readonly reviewId: string;
  /** The reviewer's account id, or null when the code host does not give one. */
  readonly accountId: string | null;
  readonly submittedAt: string;
}

/** Whose request for changes blocks: every person's. */
const everyone = (): boolean => true;

/**
 * Whether a request that stands counts, by the role of who made it. Pure, and
 * the only place that decides this: the gate, the merge queue and the command
 * that clears a request all go by it.
 *
 * Invariant: a role that could not be read always counts, whatever `rule` says.
 */
export function requestCounts(
  role: ReviewerRole,
  rule: (role: ReviewerRole) => boolean = everyone,
): boolean {
  return role.unread || rule(role);
}

/** The requests that block a merge, with the command that clears one of them. */
export interface ChangeRequests {
  readonly standing: readonly ChangeRequest[];
  /** The command tag. It is followed by a review id, or by {@link ACCOUNT_PREFIX} and an account id. */
  readonly clearTag: string;
}

/** What {@link standingReviews} decides from. */
export interface StandingInput {
  /** Every review of the pull request, oldest first. */
  readonly reviews: readonly Review[];
  readonly dismissals: readonly ReviewDismissal[];
  /** Ids of the reviews an authorised person cleared by command. */
  readonly cleared: ReadonlySet<string>;
  /** Hail's own account ids. */
  readonly selfIds: readonly string[];
  /** Ids of the dismissals by a person who may lift a hold, read now. */
  readonly authorised: ReadonlySet<ReviewDismissal>;
}

/** True for a review that may count here: submitted, by a person who is not Hail. */
export function isPersonsReview(review: Review, selfIds: readonly string[]): boolean {
  const { id, isBot } = review.author;
  return (
    isBot !== true && (id === undefined || !selfIds.includes(id)) && review.state !== "pending"
  );
}

/**
 * The reviews by people that ask for changes and still stand. Pure.
 *
 * Invariants:
 * - A request stands until the same account, by id, approves later, or an
 *   authorised person dismisses that review or clears it by command.
 * - An approval that was dismissed grants nothing, so it lifts nothing: neither
 *   when the code host dismissed it for a new commit nor when a person did.
 * - New commits lift nothing. A dismissal by the code host itself (because the
 *   review went stale), by an account that may not, or by nobody the code
 *   host names lifts nothing either.
 * - A dismissed review whose earlier state is not known counts as a request.
 * - Who the reviewer is does not matter here: `requestCounts` decides about that.
 */
export function standingReviews(input: StandingInput): Review[] {
  const last = new Map(input.dismissals.map((dismissal) => [dismissal.reviewId, dismissal]));
  let standing: Review[] = [];
  for (const review of input.reviews) {
    if (!isPersonsReview(review, input.selfIds)) continue;
    const dismissal = review.state === "dismissed" ? last.get(review.id) : undefined;
    const said = review.state === "dismissed" ? (dismissal?.previous ?? null) : review.state;
    if (said === "commented") continue;
    if (said === "approved") {
      if (review.state === "dismissed") continue;
      const { id } = review.author;
      if (id !== undefined) standing = standing.filter((earlier) => earlier.author.id !== id);
      continue;
    }
    const lifted = dismissal !== undefined && !dismissal.stale && input.authorised.has(dismissal);
    if (!lifted && !input.cleared.has(review.id)) standing.push(review);
  }
  return standing;
}

/** Before an account id after the clear command: all requests of that account up to the command. */
export const ACCOUNT_PREFIX = "account:";

const MAX_NAMED = 5;
const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const plain = (id: string | null): string =>
  id !== null && PLAIN_ID.test(id) ? id : "(not readable)";

/**
 * What the notice says about the requests that stand: who by account id, and
 * the command that clears each, ready to copy. Pure. Holds no text of a review
 * and no login.
 */
export function describeChangeRequests({ standing, clearTag }: ChangeRequests): string {
  const named = standing.slice(0, MAX_NAMED).map((request) => {
    const id = plain(request.accountId);
    const who = request.trusted
      ? `The account with id ${id}`
      : `The account with id ${id}, which is not on the list of trusted accounts${request.noWriteAccess ? " and cannot write to this repository" : ""},`;
    return `${who} requested changes. To clear only that review: \`${clearTag} ${plain(request.reviewId)}\`.`;
  });
  const more = standing.length - named.length;
  const ids = standing.flatMap(({ accountId: id }) =>
    id !== null && PLAIN_ID.test(id) ? [id] : [],
  );
  const repeated = [...new Set(ids.filter((id, at) => ids.indexOf(id) !== at))];
  const all = repeated
    .slice(0, MAX_NAMED)
    .map((id) => `To clear all by ${id} so far: \`${clearTag} ${ACCOUNT_PREFIX}${id}\`.`);
  return [
    `${String(standing.length)} review(s) by people request changes.`,
    ...named,
    ...(more > 0 ? [`${String(more)} more stand.`] : []),
    ...all,
    "A request stands until the same reviewer approves, or somebody who may lift a hold clears it with that command or dismisses the review. New commits do not lift it, nor an approval that was dismissed, and neither does the code host when it dismisses a review as stale.",
  ].join(" ");
}

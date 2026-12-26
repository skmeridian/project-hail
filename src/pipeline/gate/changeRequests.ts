import type { Review, ReviewDismissal } from "../../forge/types.js";
import { tagHint } from "../notices.js";

/** What is known about the role of a reviewer. */
export interface ReviewerRole {
  /** True when a source of roles could not be read, so the account may be more than this says. */
  readonly unread: boolean;
  /** Whether the account may start the fixer, so whether it is on the trusted side. */
  readonly trusted: boolean;
  /** Whether the account holds any role here, from any source. */
  readonly listed: boolean;
  /** Whether the code host says that the account can write to the repository. `unread`: it did not say. */
  readonly writes: "yes" | "no" | "unread";
}

/**
 * Whose request for changes blocks a merge: `writers`, the accounts that can
 * write to the repository or hold a role in Hail, or `everyone`.
 */
export type RequestsFrom = "writers" | "everyone";

/** One review by a person that asks for changes and still blocks the merge. */
export interface ChangeRequest extends ReviewerRole {
  readonly reviewId: string;
  /** The reviewer's account id, or null when the code host does not give one. */
  readonly accountId: string | null;
  readonly submittedAt: string;
}

/**
 * Whether a request that stands counts, by the role of who made it. Pure, and
 * the only place that decides this: the gate, the merge queue and the command
 * that clears a request all go by it.
 *
 * Invariant: under `writers` a request counts unless Hail KNOWS that the
 * account holds no role and cannot write. A role or an access that could not
 * be read, or that nobody can look up on this code host, counts.
 */
export function requestCounts(role: ReviewerRole, from: RequestsFrom): boolean {
  return from === "everyone" || role.unread || role.listed || role.writes !== "no";
}

/**
 * Whether a request counts for no other reason than that the role or the
 * access of its author could not be read. Pure.
 */
export function countsUnread(role: ReviewerRole, from: RequestsFrom): boolean {
  const known = { ...role, unread: false, writes: role.writes === "yes" ? "yes" : "no" } as const;
  return requestCounts(role, from) && !requestCounts(known, from);
}

/** The requests for changes that stand on a pull request. */
export interface StandingRequests {
  /** Those that block the merge. */
  readonly standing: readonly ChangeRequest[];
  /** Those that do not, because of who made them. People are told once per account. */
  readonly uncounted: readonly ChangeRequest[];
}

/** The requests that stand, with the command that clears one of them. */
export interface ChangeRequests extends StandingRequests {
  /** The command tag. It is followed by a review id, or by {@link ACCOUNT_PREFIX} and an account id. */
  readonly clearTag: string;
  /** The command that starts the fixer. */
  readonly fixTag: string;
  /** Whether one of them may start the fixer by itself now (`fix.on_change_request`). */
  readonly startsFixer: boolean;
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

/** The requests of each account, oldest first. One without an account id is an account of its own. Pure. */
function byAccount(standing: readonly ChangeRequest[]): (readonly [ChangeRequest, ...string[]])[] {
  const accounts = new Map<string, [ChangeRequest, ...string[]]>();
  for (const request of standing) {
    const id = request.accountId ?? "";
    const key = id === "" ? `review:${request.reviewId}` : `account:${id}`;
    const [, ...earlier] = accounts.get(key) ?? [request];
    accounts.set(key, [request, ...earlier, request.reviewId]);
  }
  return [...accounts.values()];
}

/**
 * What the notice says about the requests that stand: who by account id, and
 * the command that clears them, ready to copy. An account counts once, by its
 * id, however many of its reviews stand, and as its latest one describes it.
 * Pure. Holds no text of a review and no login.
 */
export function describeChangeRequests({
  standing,
  clearTag,
  fixTag,
}: Omit<ChangeRequests, "uncounted">): string {
  const accounts = byAccount(standing);
  const named = accounts.slice(0, MAX_NAMED).map(([latest, ...reviewIds]) => {
    const known = latest.trusted
      ? ""
      : latest.unread || latest.writes === "unread"
        ? ", whose role or access Hail could not read, so its request counts,"
        : `, which is not on the list of trusted accounts${latest.writes === "no" ? " and cannot write to this repository" : ""},`;
    const id = plain(latest.accountId);
    const many = reviewIds.length > 1;
    const what =
      many && id === latest.accountId ? [`${ACCOUNT_PREFIX}${id}`] : reviewIds.map(plain);
    const commands = what.slice(0, MAX_NAMED).map((name) => `\`${clearTag} ${name}\``);
    return `The account with id ${id}${known} requested changes${many ? ` in ${String(reviewIds.length)} reviews` : ""}. To clear ${many ? "them all" : "that review"}: ${commands.join(", ")}.`;
  });
  const more = accounts.length - named.length;
  return [
    `${String(accounts.length)} account(s) request changes.`,
    ...named,
    ...(more > 0 ? [`${String(more)} more do.`] : []),
    ...(standing.some(({ trusted }) => trusted)
      ? [
          `\`${fixTag}\` hands the requests of trusted accounts to the fixer, if there is one. With the setting \`fix.on_change_request\`, a new one starts it once by itself.`,
        ]
      : []),
    "A request stands until the same reviewer approves, or somebody who may lift a hold clears it with that command or dismisses the review. New commits do not lift it, nor an approval that was dismissed, and neither does the code host when it dismisses a review as stale.",
  ].join(" ");
}

/** The most review ids that {@link describeUncounted} names. */
const MAX_REVIEWS_NAMED = 5;

/**
 * What people are told about the requests of one account that do not block.
 * Pure. Holds no text of a review and no login.
 */
export function describeUncounted(about: {
  readonly accountId: string;
  readonly reviewIds: readonly string[];
  readonly holdTag: string;
}): string {
  const reviews = about.reviewIds.slice(0, MAX_REVIEWS_NAMED).map(plain).join(", ");
  return [
    "**A review requests changes, and that request does NOT block the merge.**",
    `The account with id ${plain(about.accountId)} made it. That account cannot write to this repository and has no role in Hail. Review: ${reviews}. The same holds for later reviews by this account.`,
    "Hail merges when everything else allows it, and does not give the text of the review to the fixer. Please read the review.",
    "A comment thread is different: Hail starts no merge while one is open, whoever opened it. Somebody has to resolve it.",
    `- To stop the merge, comment ${tagHint(about.holdTag)} or request changes yourself.`,
    "- To let the request of every person block, set `approval.change_requests` to `everyone` for this repository.",
  ].join("\n\n");
}

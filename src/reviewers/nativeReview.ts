import { assertSummonContext } from "./summonContext.js";
import type { Sha } from "../forge/types.js";
import {
  accountIds,
  actorMatcher,
  assertPolicy,
  commitMatchesHead,
  ReviewerSpecError,
  timeOf,
  windowElapsed,
} from "./shared.js";
import type { ReviewerAccount } from "./shared.js";
import type { ExternalReviewer, FindingRef, ReviewerPolicy } from "./types.js";

/**
 * Approval by people (or any accounts) through the code host's own review
 * feature: enough of the listed accounts must have approved the head commit.
 */
export interface NativeReviewSpec {
  readonly kind: "native-review";
  readonly id: string;
  /** Accounts whose reviews count, by stable account id. */
  readonly users?: readonly ReviewerAccount[];
  /** Teams whose members' reviews count. The host resolves membership when it builds the reviewer. */
  readonly teams?: readonly string[];
  /** Distinct approvers required at the head. Default 1. */
  readonly minApprovals?: number;
  /** Logins to request a review from when summoned. Default: none (just wait). Asking grants nothing: only `users` and `teams` decide whose review counts. */
  readonly requestReview?: readonly string[];
  /** Open, current threads by these accounts block approval. Default true. */
  readonly unresolvedThreads?: boolean;
  readonly policy: ReviewerPolicy;
}

/** What the host resolved for a {@link NativeReviewSpec} that names teams. */
export interface NativeReviewOptions {
  /** Team name to member accounts. A listed team that is missing here is refused: an unknown team approves nothing. */
  readonly teamMembers?: Readonly<Record<string, readonly ReviewerAccount[]>>;
}

/**
 * Builds a reviewer that reads native approvals.
 *
 * Accounts are told apart by stable account id, never by login. Each account's newest position decides for that account: an approval counts
 * only when the forge recorded it against the head commit (or, with
 * `allowTimeBoundApproval`, when the forge records no commit and it came after
 * the head was pushed); "changes requested" stands until that account reviews
 * again or the review is dismissed. Positions are state the forge binds to a
 * commit, so they stand regardless of when the review was requested.
 */
export function createNativeReviewReviewer(
  spec: NativeReviewSpec,
  options: NativeReviewOptions = {},
): ExternalReviewer {
  const { id, policy } = spec;
  assertPolicy(id, policy);
  const accounts = [...(spec.users ?? [])];
  for (const team of spec.teams ?? []) {
    const members = options.teamMembers?.[team];
    if (members === undefined) {
      throw new ReviewerSpecError(id, `team "${team}" was not resolved to its members`);
    }
    accounts.push(...members);
  }
  const isMine = actorMatcher(id, accounts);
  const distinct = accountIds(accounts).size;
  const needed = spec.minApprovals ?? 1;
  if (!Number.isInteger(needed) || needed < 1 || needed > distinct) {
    throw new ReviewerSpecError(
      id,
      `minApprovals must be between 1 and the number of accounts (${String(distinct)})`,
    );
  }
  const requestReview = spec.requestReview ?? [];
  const threadsBlock = spec.unresolvedThreads !== false;

  const verdictAt: ExternalReviewer["verdictAt"] = (activity, head: Sha) => {
    if (activity.head !== head) return { kind: "none" };
    const pushed = timeOf(activity.headPushedAt);

    // Newest position per account. "commented" and unpublished reviews change nobody's position.
    const positions = new Map<string, (typeof activity.reviews)[number]>();
    const ordered = [...activity.reviews].sort(
      (a, b) => (timeOf(a.submittedAt) ?? -Infinity) - (timeOf(b.submittedAt) ?? -Infinity),
    );
    for (const review of ordered) {
      if (!isMine(review.author)) continue;
      if (review.state === "commented" || review.state === "pending") continue;
      // `isMine` holds only for an actor with an id.
      positions.set(review.author.id ?? "", review);
    }

    const findings: FindingRef[] = [];
    let approvals = 0;
    let evidenceId = "";
    let timeBound = false;
    for (const review of positions.values()) {
      if (review.state === "changes_requested") {
        findings.push({ source: "review", id: review.id, body: review.body });
        continue;
      }
      if (review.state !== "approved") continue;
      const at = timeOf(review.submittedAt);
      if (review.commit !== undefined) {
        if (!commitMatchesHead(review.commit, head)) continue;
      } else if (policy.allowTimeBoundApproval && pushed !== null && at !== null && at > pushed) {
        timeBound = true;
      } else {
        continue;
      }
      approvals += 1;
      evidenceId = `review:${review.id}`;
    }

    if (threadsBlock) {
      for (const t of activity.threads) {
        if (t.resolved || t.outdated === true || t.author === null || !isMine(t.author)) continue;
        findings.push({
          source: "thread",
          id: t.id,
          body: t.body,
          ...(t.path === null ? {} : { path: t.path }),
          ...(t.line === null ? {} : { line: t.line }),
        });
      }
    }

    if (findings.length > 0) return { kind: "changes", at: head, findings };
    if (approvals >= needed) {
      return { kind: "approved", at: head, evidenceId, binding: timeBound ? "time" : "commit" };
    }
    return { kind: "none" };
  };

  return {
    id,
    policy,
    isMine,
    async summon(context) {
      assertSummonContext(context);
      if (!policy.autoReviewsOnPush && requestReview.length > 0) {
        await context.requestReview(requestReview);
      }
      return { head: context.head, attempt: context.attempt, at: context.now.toISOString() };
    },
    verdictAt,
    isSilent(activity, receipt, now) {
      if (verdictAt(activity, receipt.head, receipt).kind !== "none") return false;
      return windowElapsed(timeOf(receipt.at), now, policy.silenceMinutes);
    },
  };
}

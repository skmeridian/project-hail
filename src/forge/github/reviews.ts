import { HostError } from "../types.js";
import type { ApprovalRecord, ApprovalState, ApprovalSummary } from "../types.js";
import type { ForgeIdentity, PrRef, Review, ReviewDismissal, Sha } from "../types.js";
import type { GitHubApi } from "./api.js";
import { at, optSha, optString, reqString } from "./json.js";
import {
  ACTOR_FIELDS,
  GHOST_LOGIN,
  graphqlActor,
  mapDismissal,
  mapReview,
  reviewState,
} from "./map.js";
import { issuePath } from "./labels.js";
import type { WritePacer } from "./pacing.js";
import { pullNode, pullPath, pullVariables } from "./pulls.js";
import type { GitHubPullRequestReads } from "./pulls.js";

const WHAT = "GitHub response";

/** The review read operations. */
export interface GitHubReviewReads {
  list(pr: PrRef): Promise<Review[]>;
  dismissals(pr: PrRef): Promise<ReviewDismissal[]>;
  approvals(pr: PrRef): Promise<ApprovalSummary>;
}

const APPROVALS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewDecision
      latestOpinionatedReviews(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { state submittedAt author { ${ACTOR_FIELDS} } commit { oid } }
      }
    }
  }
}`;

function approvalState(decision: unknown): ApprovalState {
  // Null: no rule asks for a review, so GitHub has no verdict.
  if (decision === null || decision === undefined) return "none";
  if (decision === "APPROVED") return "approved";
  if (decision === "CHANGES_REQUESTED") return "changes_requested";
  if (decision === "REVIEW_REQUIRED") return "review_required";
  throw new HostError("validation", `${WHAT}: unknown review decision`);
}

/**
 * Builds the review reads.
 *
 * - `list` returns every review, oldest first, or throws `truncated`.
 * - `dismissals` reads the pull request's events: a review only says that it
 *   was dismissed, not by whom, why, or what it had said.
 * - `approvals` returns GitHub's own verdict plus each reviewer's latest
 *   opinion together with the commit it was given on. An approval binds to
 *   that commit only; a record without a commit binds to nothing.
 */
export function createReviewReads(api: GitHubApi): GitHubReviewReads {
  return {
    async list(pr: PrRef): Promise<Review[]> {
      const raw = await api.paginate({
        method: "GET",
        path: `${pullPath(pr)}/reviews`,
        repo: pr.repo,
      });
      return raw.map(mapReview);
    },

    async dismissals(pr: PrRef): Promise<ReviewDismissal[]> {
      const raw = await api.paginate({
        method: "GET",
        path: `${issuePath({ kind: "pr", ...pr })}/events`,
        repo: pr.repo,
      });
      return raw.filter((event) => at(event, "event") === "review_dismissed").map(mapDismissal);
    },

    async approvals(pr: PrRef): Promise<ApprovalSummary> {
      let decision: unknown;
      const nodes = await api.graphqlAll(
        APPROVALS_QUERY,
        pullVariables(pr),
        (data) => {
          const pull = pullNode(data);
          decision = pull["reviewDecision"];
          return pull["latestOpinionatedReviews"];
        },
        { repo: pr.repo },
      );
      const approvers: ApprovalRecord[] = [];
      for (const node of nodes) {
        const state = reviewState(reqString(node, "state", WHAT));
        if (state !== "approved" && state !== "changes_requested") continue;
        const commit = optSha(node, "commit.oid", WHAT);
        approvers.push({
          approver: graphqlActor(at(node, "author")) ?? { login: GHOST_LOGIN },
          state,
          ...(commit === undefined ? {} : { commit }),
          at: optString(node, "submittedAt", WHAT) ?? "",
        });
      }
      return { state: approvalState(decision), approvers };
    },
  };
}

/** The review write operations. */
export interface GitHubReviewWrites {
  approve(pr: PrRef, body: string, options?: { expectedHead?: Sha }): Promise<void>;
  requestReview(
    pr: PrRef,
    logins: readonly string[],
    options?: { as?: ForgeIdentity },
  ): Promise<void>;
}

/**
 * Builds the review writes.
 *
 * `approve` binds the approval to a commit. GitHub does not refuse an
 * approval for an older commit, so with `expectedHead` the head is read first
 * and a different head is `head_moved`; the approval is then submitted for
 * exactly that commit, so a head that moves in between leaves an approval of
 * the old commit, never of the new one.
 */
export function createReviewWrites(
  api: GitHubApi,
  reads: Pick<GitHubPullRequestReads, "get">,
  pacer: WritePacer,
): GitHubReviewWrites {
  return {
    async approve(pr, body, options = {}): Promise<void> {
      const expected = options.expectedHead?.toLowerCase();
      if (expected !== undefined && (await reads.get(pr)).headSha !== expected) {
        throw new HostError("head_moved", "the head changed before the approval");
      }
      await pacer.run(undefined, () =>
        api.json({
          method: "POST",
          path: `${pullPath(pr)}/reviews`,
          repo: pr.repo,
          body: {
            event: "APPROVE",
            body,
            ...(expected === undefined ? {} : { commit_id: expected }),
          },
        }),
      );
    },

    async requestReview(pr, logins, options = {}): Promise<void> {
      if (logins.length === 0) return;
      await pacer.run(options.as, () =>
        api.json({
          method: "POST",
          path: `${pullPath(pr)}/requested_reviewers`,
          repo: pr.repo,
          body: { reviewers: [...logins] },
          ...(options.as === undefined ? {} : { identity: options.as }),
        }),
      );
    },
  };
}

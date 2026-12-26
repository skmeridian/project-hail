import { HostError, isHostError } from "../types.js";
import type { MergeOptions, PrRef, PullRequests, RepoRef, Sha } from "../types.js";
import { isFullCommitId } from "../../util/commitId.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { optBool, optSha } from "./json.js";
import { mapPullRequest } from "./map.js";
import type { WritePacer } from "./pacing.js";
import { pullPath } from "./pulls.js";
import type { GitHubPullRequestReads } from "./pulls.js";
import { ProtectedBranchRefused } from "./types.js";
import type { GitHubPullRequest } from "./types.js";
import { readAccepted, unconfirmed } from "../accepted.js";

/** The pull request write operations. */
export interface GitHubPullRequestWrites extends Pick<
  PullRequests,
  "update" | "setDraft" | "merge"
> {
  create(repo: RepoRef, input: Parameters<PullRequests["create"]>[1]): Promise<GitHubPullRequest>;
}

/** What the writes need from the rest of the adapter. */
export interface PullWriteDeps {
  readonly api: GitHubApi;
  readonly reads: GitHubPullRequestReads;
  readonly pacer: WritePacer;
}

const READY = `mutation($id: ID!) {
  markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`;
const TO_DRAFT = `mutation($id: ID!) {
  convertPullRequestToDraft(input: { pullRequestId: $id }) { pullRequest { isDraft } }
}`;

/** The commit message in GitHub's names. A rebase writes no commit of its own, so it gets none. */
function messageOf({ method, commitTitle, commitBody }: MergeOptions): Record<string, string> {
  if (method === "rebase") return {};
  return {
    ...(commitTitle === undefined ? {} : { commit_title: commitTitle }),
    ...(commitBody === undefined ? {} : { commit_message: commitBody }),
  };
}

/**
 * Builds the pull request writes.
 *
 * `merge` is the most guarded call in the adapter:
 * - the expected head is mandatory and is sent as GitHub's own `sha` guard,
 *   so a head that moved is refused by GitHub, not by a race-prone pre-check;
 * - an answer whose outcome is unknown (a server error, a lost connection)
 *   is settled by reading the pull request, never by sending the merge again.
 *   When that read fails too, the outcome stays unknown: the error of the read
 *   says nothing about the merge and is not passed on;
 * - a refusal is classified by reading why: `head_moved`, `conflict`,
 *   {@link ProtectedBranchRefused}, or plain `not_mergeable`;
 * - it does nothing after the merge that could fail and hide it. GitHub's merge
 *   call cannot delete the head branch, so `deleteBranch` has no effect here:
 *   the caller deletes it with `RepoMeta.deleteBranch`.
 */
export function createPullRequestWrites(deps: PullWriteDeps): GitHubPullRequestWrites {
  const { api, reads, pacer } = deps;

  /** Reads why GitHub refused a merge and returns the matching typed error. */
  async function refusal(pr: PrRef, expectedHead: Sha, cause: HostError): Promise<HostError> {
    const status = cause.status;
    const state = await reads.mergeability(pr);
    if (state.headSha !== expectedHead.toLowerCase()) {
      return new HostError("head_moved", "the head changed before the merge", status, { cause });
    }
    if (state.blockedReasons.includes("conflicts")) {
      return new HostError("conflict", "the pull request conflicts with its base", status, {
        cause,
      });
    }
    if (state.blockedReasons.includes("protection")) {
      return new ProtectedBranchRefused("branch protection refused the merge", status, { cause });
    }
    return new HostError(
      "not_mergeable",
      `GitHub refused the merge (${state.raw ?? "unknown"})`,
      status,
      {
        cause,
      },
    );
  }

  return {
    async create(repo, input): Promise<GitHubPullRequest> {
      const json = await pacer.run(undefined, () =>
        api.json({
          method: "POST",
          path: `${repoPath(repo)}/pulls`,
          repo,
          body: {
            title: input.title,
            head: input.head,
            base: input.base,
            body: input.body,
            ...(input.draft === undefined ? {} : { draft: input.draft }),
          },
        }),
      );
      return mapPullRequest(json, repo);
    },

    async update(pr, patch): Promise<void> {
      const body = {
        ...(patch.title === undefined ? {} : { title: patch.title }),
        ...(patch.body === undefined ? {} : { body: patch.body }),
        ...(patch.baseBranch === undefined ? {} : { base: patch.baseBranch }),
      };
      if (Object.keys(body).length === 0) return;
      await pacer.run(undefined, () =>
        api.json({ method: "PATCH", path: pullPath(pr), repo: pr.repo, body }),
      );
    },

    async setDraft(pr, draft): Promise<void> {
      const pull = await reads.get(pr);
      // Check-then-act: asking for the state it already has is not an error.
      if (pull.draft === draft) return;
      await pacer.run(undefined, () =>
        api.graphql(draft ? TO_DRAFT : READY, { id: pull.hostId }, { repo: pr.repo }),
      );
    },

    async merge(pr, options): Promise<{ mergeCommit?: Sha }> {
      const expectedHead = options.expectedHead.toLowerCase();
      if (!isFullCommitId(expectedHead)) {
        throw new HostError("validation", "a merge names the full head commit it expects");
      }
      let mergeCommit: Sha | undefined;
      try {
        const json = await pacer.run(undefined, () =>
          api.json({
            method: "PUT",
            path: `${pullPath(pr)}/merge`,
            repo: pr.repo,
            body: { sha: expectedHead, merge_method: options.method, ...messageOf(options) },
          }),
        );
        const answer = await readAccepted(() => ({
          merged: optBool(json, "merged", "GitHub response"),
          sha: optSha(json, "sha", "GitHub response"),
        }));
        if (answer.merged === undefined) throw unconfirmed("the answer does not say it");
        if (!answer.merged) {
          throw new HostError("not_mergeable", "GitHub answered the merge without merging");
        }
        mergeCommit = answer.sha;
      } catch (err) {
        if (!isHostError(err)) throw err;
        if (err.kind === "transient") {
          // Unknown outcome (a timeout, an aborted write, a 5xx): the request
          // may have been applied. Read, do not resend.
          const after = await reads.get(pr).catch(() => {
            throw err;
          });
          if (after.state !== "merged" || after.headSha !== expectedHead) throw err;
          mergeCommit = after.mergeCommit;
        } else if (err.status === 409) {
          throw new HostError("head_moved", "the head changed before the merge", 409, {
            cause: err,
          });
        } else if (err.status === 405 || err.kind === "not_mergeable" || err.kind === "conflict") {
          throw await refusal(pr, expectedHead, err);
        } else {
          throw err;
        }
      }
      return mergeCommit === undefined ? {} : { mergeCommit };
    },
  };
}

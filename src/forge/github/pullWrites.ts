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

/** The outcome of a merge, with what happened to the head branch. */
export interface GitHubMergeResult {
  readonly mergeCommit?: Sha;
  /** True when `deleteBranch` was asked for and the branch was deleted. */
  readonly branchDeleted: boolean;
}

/** The pull request write operations. */
export interface GitHubPullRequestWrites extends Pick<PullRequests, "update" | "setDraft"> {
  create(repo: RepoRef, input: Parameters<PullRequests["create"]>[1]): Promise<GitHubPullRequest>;
  merge(pr: PrRef, options: MergeOptions): Promise<GitHubMergeResult>;
}

/** What the writes need from the rest of the adapter. */
export interface PullWriteDeps {
  readonly api: GitHubApi;
  readonly reads: GitHubPullRequestReads;
  readonly pacer: WritePacer;
  /** Deletes a branch; used only after a merge that asked for it. */
  readonly deleteBranch: (repo: RepoRef, branch: string, expectedHead: Sha) => Promise<void>;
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
 *   is settled by reading the pull request, never by sending the merge again;
 * - a refusal is classified by reading why: `head_moved`, `conflict`,
 *   {@link ProtectedBranchRefused}, or plain `not_mergeable`;
 * - the head branch is deleted only on request, only for a same-repository
 *   head, and only after confirming that no open pull request targets it.
 *   When that cannot be confirmed the branch stays.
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

  async function deleteHeadBranch(pull: GitHubPullRequest, merged: Sha): Promise<boolean> {
    if (pull.headIsFork) return false;
    try {
      const dependants = await reads.list(pull.ref.repo, {
        state: "open",
        baseBranch: pull.headBranch,
      });
      if (dependants.length > 0) return false;
      await deps.deleteBranch(pull.ref.repo, pull.headBranch, merged);
      return true;
    } catch {
      // The merge stands; a branch that could not be checked or removed stays.
      return false;
    }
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

    async merge(pr, options): Promise<GitHubMergeResult> {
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
        if (optBool(json, "merged", "GitHub response") !== true) {
          throw new HostError("not_mergeable", "GitHub answered the merge without merging");
        }
        mergeCommit = optSha(json, "sha", "GitHub response");
      } catch (err) {
        if (!isHostError(err)) throw err;
        if (err.kind === "transient") {
          // Unknown outcome (a timeout, an aborted write, a 5xx): the request
          // may have been applied. Read, do not resend.
          const after = await reads.get(pr);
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
      const branchDeleted =
        options.deleteBranch === true
          ? await deleteHeadBranch(await reads.get(pr), expectedHead)
          : false;
      return { ...(mergeCommit === undefined ? {} : { mergeCommit }), branchDeleted };
    },
  };
}

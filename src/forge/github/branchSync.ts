import { HostError, isHostError } from "../types.js";
import type { BranchSync, PrRef, Sha } from "../types.js";
import { encodeRefPath, repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { reqInt } from "./json.js";
import type { WritePacer } from "./pacing.js";
import { pullPath } from "./pulls.js";
import type { GitHubPullRequestReads } from "./pulls.js";

/**
 * Builds the server-side branch update.
 *
 * GitHub merges the base into the head branch (a merge commit, never a
 * rebase) only if the head is still `expectedHead`. The update is accepted
 * asynchronously, so success means "accepted"; the new head arrives as a
 * push event. GitHub answers one status for every refusal, so the reason is
 * read afterwards:
 *
 * - the head is not the expected one: `head_moved`;
 * - the merge would conflict: `conflict`;
 * - the branch already contains the base: success, which makes a repeated
 *   call harmless.
 */
export function createBranchSync(
  api: GitHubApi,
  reads: Pick<GitHubPullRequestReads, "get" | "mergeability">,
  pacer: WritePacer,
): BranchSync {
  return {
    async updateFromBase(pr: PrRef, expectedHead: Sha): Promise<void> {
      const expected = expectedHead.toLowerCase();
      try {
        await pacer.run(undefined, () =>
          api.rest({
            method: "PUT",
            path: `${pullPath(pr)}/update-branch`,
            repo: pr.repo,
            body: { expected_head_sha: expected },
          }),
        );
      } catch (err) {
        if (!isHostError(err, "validation") && !isHostError(err, "conflict")) throw err;
        const pull = await reads.get(pr);
        if (pull.headSha !== expected) {
          throw new HostError(
            "head_moved",
            "the head changed before the branch update",
            err.status,
            {
              cause: err,
            },
          );
        }
        if ((await reads.mergeability(pr)).conflicts === "conflicting") {
          throw new HostError(
            "conflict",
            "the base does not merge cleanly into the branch",
            err.status,
            {
              cause: err,
            },
          );
        }
        const compare = await api.json({
          method: "GET",
          path: `${repoPath(pr.repo)}/compare/${encodeRefPath(pull.baseBranch)}...${expected}`,
          repo: pr.repo,
        });
        if (reqInt(compare, "behind_by", "GitHub response") === 0) return;
        throw err;
      }
    },
  };
}

import type { PullRequest } from "../types.js";
import { encodeRefPath, repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { reqInt } from "./json.js";

/**
 * Builds the read that says whether the base branch has commits a head lacks
 * ("Compare two commits": Contents, read). `mergeStateStatus` cannot be used
 * for a "no": it names one reason at a time and says BEHIND only when nothing
 * else blocks the merge and the repository's rules ask for an up-to-date branch.
 *
 * Invariant: the comparison names the commit of `pull`, not its branch, so
 * the answer is about the head that is judged.
 */
export function createBehindBase(api: GitHubApi): (pull: PullRequest) => Promise<boolean> {
  return async ({ ref: { repo }, baseBranch, headSha }) => {
    const answer = await api.json({
      method: "GET",
      path: `${repoPath(repo)}/compare/${encodeRefPath(baseBranch)}...${headSha}`,
      repo,
      // Only the count is wanted: the first page would carry the changed files too.
      query: { per_page: "1", page: "2" },
    });
    return reqInt(answer, "behind_by", "GitHub response") > 0;
  };
}

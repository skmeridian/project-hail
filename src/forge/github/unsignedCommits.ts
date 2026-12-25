import { HostError } from "../types.js";
import type { PullRequest, Sha } from "../types.js";
import type { GitHubApi } from "./api.js";
import { reqBool, reqSha } from "./json.js";
import { pullPath } from "./pulls.js";

const WHAT = "GitHub response";

/** "List commits on a pull request" names at most this many. */
const MOST = 250;

/**
 * Builds the read of the commits of a pull request that GitHub does not call
 * verified, from "List commits on a pull request" (Pull requests, read).
 *
 * Invariant: an empty list means that GitHub named every commit up to exactly
 * this head and verified each. A list that may be cut off, that ends at
 * another commit or that is empty is an error, never "all signed".
 */
export function createUnsignedCommits(
  api: GitHubApi,
): (pull: PullRequest) => Promise<readonly Sha[]> {
  return async ({ ref, headSha }) => {
    const path = `${pullPath(ref)}/commits`;
    const entries = await api.paginate({ method: "GET", path, repo: ref.repo });
    if (entries.length >= MOST) {
      throw new HostError("truncated", "GitHub may not list every commit of this pull request");
    }
    const commits = entries.map((entry) => ({
      sha: reqSha(entry, "sha", WHAT),
      verified: reqBool(entry, "commit.verification.verified", WHAT),
    }));
    if (commits.at(-1)?.sha !== headSha) {
      throw new HostError("transient", "the listed commits do not end at the head");
    }
    return commits.filter(({ verified }) => !verified).map(({ sha }) => sha);
  };
}

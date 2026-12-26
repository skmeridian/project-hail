import { HostError } from "../types.js";
import type { PullCommit, PullRequest, Sha } from "../types.js";
import type { GitHubApi } from "./api.js";
import { optString, reqArray, reqBool, reqSha, reqString } from "./json.js";
import { commitAccounts } from "./map.js";
import { pullPath } from "./pulls.js";

const WHAT = "GitHub response";

/** "List commits on a pull request" names at most this many. */
const MOST = 250;

/**
 * What GitHub lists as the commits of a pull request ("List commits on a pull
 * request": Pull requests, read), each read by `entryOf`, oldest first.
 *
 * Invariant: complete and up to exactly this head. A list that may be cut
 * off, that ends at another commit or that is empty is an error.
 */
async function listed<T>(
  api: GitHubApi,
  { ref, headSha }: PullRequest,
  entryOf: (entry: unknown) => T,
): Promise<(T & { readonly sha: Sha })[]> {
  const path = `${pullPath(ref)}/commits`;
  const entries = await api.paginate({ method: "GET", path, repo: ref.repo });
  if (entries.length >= MOST) {
    throw new HostError("truncated", "GitHub may not list every commit of this pull request");
  }
  const commits = entries.map((entry) => ({
    ...entryOf(entry),
    sha: reqSha(entry, "sha", WHAT),
  }));
  if (commits.at(-1)?.sha !== headSha) {
    throw new HostError("transient", "the listed commits do not end at the head");
  }
  return commits;
}

/**
 * Builds the read of the commits of a pull request that GitHub does not call
 * verified.
 *
 * Invariant: an empty list means that GitHub named every commit up to exactly
 * this head and verified each. What {@link listed} refuses is never "all signed".
 */
export function createUnsignedCommits(
  api: GitHubApi,
): (pull: PullRequest) => Promise<readonly Sha[]> {
  return async (pull) => {
    const commits = await listed(api, pull, (entry) => ({
      verified: reqBool(entry, "commit.verification.verified", WHAT),
    }));
    return commits.filter(({ verified }) => !verified).map(({ sha }) => sha);
  };
}

/** Builds `PullRequests.commits`, with the invariant of {@link listed}. */
export function createPullCommits(
  api: GitHubApi,
): (pull: PullRequest) => Promise<readonly PullCommit[]> {
  return (pull) =>
    listed(api, pull, (entry) => ({
      message: reqString(entry, "commit.message", WHAT),
      parents: reqArray(entry, "parents", WHAT).map((parent) => reqSha(parent, "sha", WHAT)),
      accountIds: commitAccounts(entry),
      emails: ["commit.author.email", "commit.committer.email"].flatMap(
        (path) => optString(entry, path, WHAT) ?? [],
      ),
    }));
}

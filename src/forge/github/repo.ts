import { HostError, isHostError } from "../types.js";
import type { PrRef, RepoMeta, RepoRef, Sha, WebTarget } from "../types.js";
import { encodeRefPath, ownerAndName, repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { reqInt, reqSha, reqString } from "./json.js";
import type { WritePacer } from "./pacing.js";
import { ProtectedBranchRefused } from "./types.js";

/** Public GitHub. A self-hosted instance uses its own host. */
export const DEFAULT_WEB_URL = "https://github.com";

/** The repository read operations and URL builders. */
export type GitHubRepoReads = Pick<
  RepoMeta,
  "defaultBranch" | "branchHead" | "cloneUrl" | "prHeadRefspec" | "webUrl"
> &
  Required<Pick<RepoMeta, "stableId">>;

/**
 * Builds the repository reads.
 *
 * - `branchHead` returns null only when GitHub says the branch does not
 *   exist; any other failure throws, so "could not read" is never mistaken
 *   for "gone".
 * - `cloneUrl` never contains a credential.
 */
export function createRepoReads(api: GitHubApi, webUrl: string = DEFAULT_WEB_URL): GitHubRepoReads {
  const web = webUrl.replace(/\/+$/u, "");
  const slugPath = (repo: RepoRef): string => {
    const { owner, name } = ownerAndName(repo);
    return `${web}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  };

  return {
    async stableId(repo: RepoRef): Promise<string> {
      const json = await api.json({ method: "GET", path: repoPath(repo), repo });
      return String(reqInt(json, "id", "GitHub response"));
    },

    async defaultBranch(repo: RepoRef): Promise<string> {
      const json = await api.json({ method: "GET", path: repoPath(repo), repo });
      return reqString(json, "default_branch", "GitHub response");
    },

    async branchHead(repo: RepoRef, branch: string): Promise<Sha | null> {
      if (branch === "") throw new HostError("validation", "a branch name is not empty");
      try {
        const json = await api.json({
          method: "GET",
          path: `${repoPath(repo)}/git/ref/heads/${encodeRefPath(branch)}`,
          repo,
        });
        // Anything but one exact ref object (an array of prefix matches, say) is not this branch.
        if (reqString(json, "ref", "GitHub response") !== `refs/heads/${branch}`) return null;
        return reqSha(json, "object.sha", "GitHub response");
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
    },

    cloneUrl(repo: RepoRef): string {
      return `${slugPath(repo)}.git`;
    },

    prHeadRefspec(pr: PrRef): string {
      return `refs/pull/${String(pr.number)}/head`;
    },

    webUrl(target: WebTarget): string {
      const base = slugPath(target.repo);
      if (target.kind === "repo") return base;
      if (target.kind === "commit") return `${base}/commit/${encodeURIComponent(target.sha)}`;
      return `${base}/${target.kind === "pr" ? "pull" : "issues"}/${String(target.number)}`;
    },
  };
}

/**
 * Builds `deleteBranch`. Deleting is idempotent: a branch that is already
 * gone is success. A refusal while the branch still exists is reported as
 * {@link ProtectedBranchRefused}. The caller has already checked that no
 * open pull request targets the branch; this function does not re-check.
 */
export function createDeleteBranch(
  api: GitHubApi,
  reads: Pick<GitHubRepoReads, "branchHead">,
  pacer: WritePacer,
): RepoMeta["deleteBranch"] {
  return async (repo: RepoRef, branch: string): Promise<void> => {
    if (branch === "") throw new HostError("validation", "a branch name is not empty");
    try {
      await pacer.run(undefined, () =>
        api.rest({
          method: "DELETE",
          path: `${repoPath(repo)}/git/refs/heads/${encodeRefPath(branch)}`,
          repo,
        }),
      );
    } catch (err) {
      if (!isHostError(err) || (err.kind !== "validation" && err.kind !== "not_found")) throw err;
      // 422 covers both "no such reference" and a refusal; reading tells them apart.
      if ((await reads.branchHead(repo, branch)) === null) return;
      throw new ProtectedBranchRefused("GitHub refused to delete the branch", err.status, {
        cause: err,
        kind: "protected_branch",
      });
    }
  };
}

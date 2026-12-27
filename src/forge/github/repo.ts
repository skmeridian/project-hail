import { isFullCommitId } from "../../util/commitId.js";
import { isRepoFilePath } from "../../util/repoFilePath.js";
import { HostError, isHostError } from "../types.js";
import type { PrRef, RepoFile, RepoMeta, RepoRef, Sha, WebTarget } from "../types.js";
import { branchMoved } from "../branchTip.js";
import { encodeRefPath, ownerAndName, repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { reqArray, reqBool, reqInt, reqSha, reqString } from "./json.js";
import type { WritePacer } from "./pacing.js";
import { ProtectedBranchRefused } from "./types.js";

/** Public GitHub. A self-hosted instance uses its own host. */
export const DEFAULT_WEB_URL = "https://github.com";

/** The repository read operations and URL builders. */
export type GitHubRepoReads = Pick<
  RepoMeta,
  "defaultBranch" | "branchHead" | "parentsOf" | "cloneUrl" | "prHeadRefspec" | "webUrl"
> &
  Required<Pick<RepoMeta, "stableId" | "isPublic" | "fileAt">>;

/**
 * Builds the repository reads.
 *
 * - `branchHead` returns null only when GitHub says the branch does not
 *   exist; any other failure throws, so "could not read" is never mistaken
 *   for "gone".
 * - `fileAt` returns null only when the commit is there and the file is not:
 *   GitHub answers a commit it does not have yet with the same status.
 * - `cloneUrl` never contains a credential.
 */
export function createRepoReads(api: GitHubApi, webUrl: string = DEFAULT_WEB_URL): GitHubRepoReads {
  const web = webUrl.replace(/\/+$/u, "");
  const slugPath = (repo: RepoRef): string => {
    const { owner, name } = ownerAndName(repo);
    return `${web}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  };

  const commitExists = async (repo: RepoRef, commit: Sha): Promise<void> => {
    try {
      await api.json({ method: "GET", path: `${repoPath(repo)}/git/commits/${commit}`, repo });
    } catch (err) {
      if (!isHostError(err, "not_found")) throw err;
      throw new HostError("transient", "GitHub does not have the commit to read a file at");
    }
  };

  return {
    async stableId(repo: RepoRef): Promise<string> {
      const json = await api.json({ method: "GET", path: repoPath(repo), repo });
      return String(reqInt(json, "id", "GitHub response"));
    },

    async isPublic(repo: RepoRef): Promise<boolean> {
      const json = await api.json({ method: "GET", path: repoPath(repo), repo });
      return !reqBool(json, "private", "GitHub response");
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

    async parentsOf(repo: RepoRef, commit: Sha): Promise<readonly Sha[]> {
      if (!isFullCommitId(commit)) {
        throw new HostError("validation", "the parents of a commit are read at its full id");
      }
      const json = await api.json({
        method: "GET",
        path: `${repoPath(repo)}/git/commits/${commit}`,
        repo,
      });
      // An answer about another commit says nothing about this one.
      if (reqSha(json, "sha", "GitHub response") !== commit) {
        throw new HostError("transient", "GitHub answered with another commit");
      }
      return reqArray(json, "parents", "GitHub response").map((parent) =>
        reqSha(parent, "sha", "GitHub response"),
      );
    },

    async fileAt(
      repo: RepoRef,
      path: string,
      commit: Sha,
      maxBytes: number,
    ): Promise<RepoFile | null> {
      if (!isRepoFilePath(path)) {
        throw new HostError("validation", "a file is named by its path inside the repository");
      }
      if (!isFullCommitId(commit)) {
        throw new HostError("validation", "a file is read at a full commit id");
      }
      let json: unknown;
      try {
        json = await api.json({
          method: "GET",
          path: `${repoPath(repo)}/contents/${encodeRefPath(path)}`,
          query: { ref: commit },
          repo,
        });
      } catch (err) {
        if (!isHostError(err, "not_found")) throw err;
        await commitExists(repo, commit);
        return null;
      }
      // A directory is a list; a submodule is an object of another type.
      if (Array.isArray(json) || reqString(json, "type", "GitHub response") !== "file") {
        return { kind: "not-text" };
      }
      const bytes = reqInt(json, "size", "GitHub response");
      if (bytes > maxBytes) return { kind: "too-large", bytes };
      if (reqString(json, "encoding", "GitHub response") !== "base64") {
        throw new HostError("validation", "GitHub sent a file in an encoding that is not known");
      }
      const raw = Buffer.from(reqString(json, "content", "GitHub response"), "base64");
      if (raw.length !== bytes) throw new HostError("transient", "GitHub sent a part of a file");
      try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
        return text.includes("\0") ? { kind: "not-text" } : { kind: "text", text, bytes };
      } catch {
        return { kind: "not-text" };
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

const REPOSITORY_ID = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) { id }
}`;

const DELETE_REF = `mutation($repo: ID!, $name: GitRefname!, $expected: GitObjectID!, $zero: GitObjectID!) {
  updateRefs(input: {
    repositoryId: $repo, refUpdates: [{ name: $name, beforeOid: $expected, afterOid: $zero }]
  }) { clientMutationId }
}`;

/**
 * Builds `deleteBranch`. GitHub itself compares the commit: `updateRefs`
 * refuses when the ref is not at `beforeOid`, and an `afterOid` of zeros
 * deletes it. The REST deletion takes whatever is there.
 *
 * Deleting is idempotent: a branch that is already gone is success. A refusal
 * and an unknown outcome are settled by reading: another commit is
 * `head_moved`. At the same commit a refusal is {@link ProtectedBranchRefused},
 * and an unknown outcome stays unknown, also when that read fails. The caller
 * has already checked that no open pull request targets the branch; this
 * function does not re-check.
 */
export function createDeleteBranch(
  api: GitHubApi,
  reads: Pick<GitHubRepoReads, "branchHead">,
  pacer: WritePacer,
): RepoMeta["deleteBranch"] {
  return async (repo: RepoRef, branch: string, expectedHead: Sha): Promise<void> => {
    if (branch === "") throw new HostError("validation", "a branch name is not empty");
    if (!isFullCommitId(expectedHead)) {
      throw new HostError("validation", "a deletion names the full commit it expects");
    }
    const expected = expectedHead.toLowerCase();
    const found = await api.graphql(REPOSITORY_ID, { ...ownerAndName(repo) }, { repo });
    const variables = {
      repo: reqString(found, "repository.id", "GitHub response"),
      name: `refs/heads/${branch}`,
      expected,
      zero: "0".repeat(expected.length),
    };
    try {
      await pacer.run(undefined, () => api.graphql(DELETE_REF, variables, { repo }));
    } catch (err) {
      if (!isHostError(err)) throw err;
      const unknown = err.kind === "transient";
      if (!unknown && err.kind !== "validation" && err.kind !== "not_found") throw err;
      const tip = await reads.branchHead(repo, branch).catch((failed: unknown) => {
        throw unknown ? err : failed;
      });
      if (tip === null) return;
      if (tip !== expected) throw branchMoved({ cause: err });
      if (unknown) throw err;
      throw new ProtectedBranchRefused("GitHub refused to delete the branch", err.status, {
        cause: err,
        kind: "protected_branch",
      });
    }
  };
}

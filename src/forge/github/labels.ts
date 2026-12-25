import type { Target } from "../types.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { reqString } from "./json.js";

/** REST path of the issue behind a target. On GitHub a pull request is also an issue with the same number. */
export function issuePath(target: Target): string {
  return `${repoPath(target.repo)}/issues/${String(target.number)}`;
}

/** The label read operations. */
export interface GitHubLabelReads {
  list(target: Target): Promise<string[]>;
}

/**
 * Builds the label reads. `list` returns every label name or throws
 * `truncated`: the opt-in label is read through it, and a partial list would
 * read as "consent absent" or, worse, hide a hold label.
 */
export function createLabelReads(api: GitHubApi): GitHubLabelReads {
  return {
    async list(target: Target): Promise<string[]> {
      const raw = await api.paginate({
        method: "GET",
        path: `${issuePath(target)}/labels`,
        repo: target.repo,
      });
      return raw.map((label) => reqString(label, "name", "GitHub response"));
    },
  };
}

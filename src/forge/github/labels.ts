import { isHostError } from "../types.js";
import type { Labels, RepoRef, Target } from "../types.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { reqString } from "./json.js";
import type { WritePacer } from "./pacing.js";

/** REST path of the issue behind a target. On GitHub a pull request is also an issue with the same number. */
export function issuePath(target: Target): string {
  return `${repoPath(target.repo)}/issues/${String(target.number)}`;
}

/** The label read operations. */
export interface GitHubLabelReads {
  list(target: Target): Promise<string[]>;
  find(repo: RepoRef, name: string): Promise<string | null>;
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

    async find(repo: RepoRef, name: string): Promise<string | null> {
      try {
        const path = `${repoPath(repo)}/labels/${encodeURIComponent(name)}`;
        return reqString(await api.json({ method: "GET", path, repo }), "name", "GitHub response");
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
    },
  };
}

/** The label write operations. */
export type GitHubLabelWrites = Pick<Labels, "add" | "remove" | "ensure">;

/**
 * Builds the label writes. All three are idempotent: adding a present label,
 * removing an absent one and ensuring an existing one are not errors, so a
 * repeated or duplicated job is harmless.
 */
export function createLabelWrites(api: GitHubApi, pacer: WritePacer): GitHubLabelWrites {
  const reads = createLabelReads(api);
  return {
    async add(target: Target, labels: readonly string[]): Promise<void> {
      if (labels.length === 0) return;
      await pacer.run(undefined, () =>
        api.json({
          method: "POST",
          path: `${issuePath(target)}/labels`,
          repo: target.repo,
          body: { labels: [...labels] },
        }),
      );
    },

    async remove(target: Target, labels: readonly string[]): Promise<void> {
      for (const label of labels) {
        try {
          await pacer.run(undefined, () =>
            api.rest({
              method: "DELETE",
              path: `${issuePath(target)}/labels/${encodeURIComponent(label)}`,
              repo: target.repo,
            }),
          );
        } catch (err) {
          // GitHub answers 404 when the label is not on the issue.
          if (!isHostError(err, "not_found")) throw err;
        }
      }
    },

    async ensure(
      repo: RepoRef,
      label: { name: string; color: string; description?: string },
    ): Promise<"exists" | "created"> {
      const path = `${repoPath(repo)}/labels`;
      const exists = async (): Promise<boolean> => (await reads.find(repo, label.name)) !== null;
      if (await exists()) return "exists";
      try {
        await pacer.run(undefined, () =>
          api.json({
            method: "POST",
            path,
            repo,
            body: {
              name: label.name,
              // GitHub takes the colour as six hex digits without the leading `#`.
              color: label.color.replace(/^#/u, ""),
              ...(label.description === undefined ? {} : { description: label.description }),
            },
          }),
        );
        return "created";
      } catch (err) {
        // Lost a race with another creator: the label is there, which is all that was asked.
        if (isHostError(err, "validation") && (await exists())) return "exists";
        throw err;
      }
    },
  };
}

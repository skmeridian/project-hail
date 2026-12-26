import type { PullRequest } from "../../forge/types.js";
import { sharedBranch } from "../merge/ownBranch.js";
import type { SharedBranch } from "../merge/ownBranch.js";

import type { Scope } from "./common.js";

/** Reason of the stop at a pull request whose own branch Hail must not push to. */
export const SHARED_BRANCH = "shared-branch";

const WHY: Readonly<Record<SharedBranch, string>> = {
  "is-base-branch": "it is the base branch itself",
  "listed-base-branch": "it is listed in `merge.base_branches`",
  "protected-branch": "it matches `merge.protected_branches`",
  "is-default-branch": "it is the default branch of the repository",
};

/**
 * Why Hail must not push to the head branch of `pull`, as a sentence for a
 * notice, or null when it is the pull request's own. The default branch is
 * read from the code host at every call; a failed read throws.
 */
export async function sharedHead(
  { host, repo, settings }: Pick<Scope, "host" | "repo" | "settings">,
  pull: Pick<PullRequest, "headBranch" | "baseBranch">,
): Promise<string | null> {
  const isDefault = (await host.repo.defaultBranch(repo)) === pull.headBranch;
  const found = sharedBranch(pull, isDefault, settings.namedBranches);
  if (found === null) return null;
  return `Others work from the branch of this pull request (${WHY[found]}), and Hail never pushes to such a branch.`;
}

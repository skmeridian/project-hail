import type { RepoConfig } from "../../config/types.js";
import { TransientError } from "../../core/types.js";
import type { CodeHost, PullRequest } from "../../forge/types.js";
import { readBase } from "../../pipeline/handlers/baseFacts.js";
import type { TrustedInstructions } from "../../pipeline/handlers/ports.js";
import { bytes } from "./host.js";

/**
 * Reads the repository's own rules (`instructions.file`) for one run.
 *
 * Invariants:
 * - They are read at the tip of the pull request's base branch when Hail
 *   merges into it, and otherwise at the tip of the default branch. An author
 *   may be alone on any other branch, and would write the rules of their own
 *   review there.
 * - The tip is asked for just before and read by its commit id. The pull
 *   request's head is never asked, and a branch that points at it gives no
 *   rules.
 * - A file that is not there, or cannot be used, leaves the run without rules
 *   and says so (`repoFile`): only a person can change that, and a review that
 *   waited for it would never come. A read that failed throws, so the job
 *   tries again: the rules may be there, and nobody would notice.
 * - A file above the limit is not cut. Half of the rules can say the opposite
 *   of all of them.
 */
export async function readRepoInstructions(
  settings: Pick<RepoConfig, "instructions"> & {
    readonly merge: Pick<RepoConfig["merge"], "base_branches">;
  },
  pull: PullRequest,
  host: Pick<CodeHost, "prs" | "repo">,
): Promise<Pick<TrustedInstructions, "overlay" | "repoFile">> {
  const { file, max_size: limit } = settings.instructions;
  if (file === undefined) return {};
  const { repo } = pull.ref;
  // `workerStartProblems` refuses the setting on such a code host before anything runs.
  if (host.repo.fileAt === undefined)
    throw new Error("this code host cannot read instructions.file");
  const { mergesInto } = await readBase(host, pull, settings.merge.base_branches);
  const branch = mergesInto ? pull.baseBranch : await host.repo.defaultBranch(repo);
  const commit = await host.repo.branchHead(repo, branch);
  if (commit === null) throw new TransientError("the branch with the rules does not exist");
  const maxBytes = bytes(limit);
  const at = { file, branch, otherBranch: !mergesInto, commit, maxBytes };
  if (commit === pull.headSha) return { repoFile: { ...at, state: "is-head", bytes: null } };
  const found = await host.repo.fileAt(repo, file, commit, maxBytes);
  if (found === null) return { repoFile: { ...at, state: "missing", bytes: null } };
  if (found.kind === "not-text") return { repoFile: { ...at, state: "not-text", bytes: null } };
  if (found.kind === "too-large") {
    return { repoFile: { ...at, state: "too-large", bytes: found.bytes } };
  }
  if (found.text.trim() === "") {
    return { repoFile: { ...at, state: "empty", bytes: found.bytes } };
  }
  return {
    overlay: { text: found.text, source: { kind: "base-branch", sha: commit } },
    repoFile: { ...at, state: "used", bytes: found.bytes },
  };
}

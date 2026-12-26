import type { RepoConfig } from "../../config/types.js";
import { TransientError } from "../../core/types.js";
import type { CodeHost, PullRequest } from "../../forge/types.js";
import type { TrustedInstructions } from "../../pipeline/handlers/ports.js";
import { bytes } from "./host.js";

/**
 * Reads the repository's own rules (`instructions.file`) for one run.
 *
 * Invariants:
 * - They are read at the tip of the pull request's base branch, asked for
 *   just before, by its commit id. The pull request's head and its files are
 *   never asked.
 * - A file that is not there, or cannot be used, leaves the run without rules
 *   and says so (`repoFile`): only a person can change that, and a review that
 *   waited for it would never come. A read that failed throws, so the job
 *   tries again: the rules may be there, and nobody would notice.
 * - A file above the limit is not cut. Half of the rules can say the opposite
 *   of all of them.
 */
export async function readRepoInstructions(
  settings: RepoConfig["instructions"],
  pull: PullRequest,
  host: Pick<CodeHost, "repo">,
): Promise<Pick<TrustedInstructions, "overlay" | "repoFile">> {
  const { file } = settings;
  if (file === undefined) return {};
  const { repo } = pull.ref;
  // `workerStartProblems` refuses the setting on such a code host before anything runs.
  if (host.repo.fileAt === undefined)
    throw new Error("this code host cannot read instructions.file");
  const base = await host.repo.branchHead(repo, pull.baseBranch);
  if (base === null) throw new TransientError("the base branch of the pull request does not exist");
  if (base === pull.headSha) throw new TransientError("the head is on the base branch already");
  const maxBytes = bytes(settings.max_size);
  const found = await host.repo.fileAt(repo, file, base, maxBytes);
  const at = { file, base, maxBytes };
  if (found === null) return { repoFile: { ...at, state: "missing", bytes: null } };
  if (found.kind === "not-text") return { repoFile: { ...at, state: "not-text", bytes: null } };
  if (found.kind === "too-large") {
    return { repoFile: { ...at, state: "too-large", bytes: found.bytes } };
  }
  if (found.text.trim() === "") {
    return { repoFile: { ...at, state: "empty", bytes: found.bytes } };
  }
  return {
    overlay: { text: found.text, source: { kind: "base-branch", sha: base } },
    repoFile: { ...at, state: "used", bytes: found.bytes },
  };
}

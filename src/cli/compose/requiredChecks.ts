import type { RepoConfig } from "../../config/types.js";
import type { CheckRun } from "../../forge/types.js";
import { checksVerdict, resolveRequired } from "../../pipeline/checks/index.js";
import type { ChecksVerdict } from "../../pipeline/checks/index.js";
import type { Readable } from "../../pipeline/types.js";
import { toChecksConfig } from "./loop.js";

/**
 * The verdict on the required checks of a commit, from results read just now. Pure.
 *
 * Invariant: the only evaluation of required checks. Whoever needs to know
 * what is red asks here, so no two parts of Hail can disagree about it.
 */
export function requiredChecksOf(
  repo: RepoConfig,
  headSha: string,
  runs: Readable<readonly CheckRun[]>,
): ChecksVerdict {
  const settings = toChecksConfig(repo);
  const reported = runs.ok ? runs.value : [];
  // A forge that marks no result either way does not report what its branch protection requires.
  const marks =
    repo.checks.use_branch_protection && reported.some((run) => run.required !== undefined);
  const forgeRequired = marks
    ? ({ ok: true, value: reported.filter((run) => run.required === true) } as const)
    : null;
  const required = resolveRequired({ forgeRequired, reported, config: settings });
  return checksVerdict(runs, required, headSha, settings);
}

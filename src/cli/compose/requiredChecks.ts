import type { RepoConfig } from "../../config/types.js";
import { TransientError } from "../../core/types.js";
import type { CheckRun, CodeHost, PullRequest } from "../../forge/types.js";
import { currentChecks } from "../../forge/types.js";
import { checksVerdict, resolveRequired } from "../../pipeline/checks/index.js";
import type { ChecksVerdict } from "../../pipeline/checks/index.js";
import type { FailingCheck } from "../../pipeline/handlers/fixPorts.js";
import type { Readable } from "../../pipeline/types.js";
import { toChecksConfig } from "./loop.js";

/**
 * The verdict on the required checks of a commit, from results read just now. Pure.
 *
 * Invariant: the only evaluation of required checks. The merge gate and the
 * fixer both use it, so they cannot disagree about what is red.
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

/**
 * The required checks that fail at the head of `pull`, read now.
 *
 * Invariant: an empty list means the checks were read and none has failed.
 * What cannot be read or judged throws. A check that is still running or
 * never reported has not failed: the gate waits for it.
 */
export async function failingChecksAt(
  host: Pick<CodeHost, "checks">,
  repo: RepoConfig,
  pull: PullRequest,
): Promise<readonly FailingCheck[]> {
  const { headSha } = pull;
  const runs = currentChecks(await host.checks.atCommit(pull.ref.repo, headSha), headSha);
  const verdict = requiredChecksOf(repo, headSha, { ok: true, value: runs });
  if (verdict.verdict === "unreadable") {
    const text = `the required checks could not be judged (${verdict.reason})`;
    throw verdict.transient === true ? new TransientError(text) : new Error(text);
  }
  return verdict.failing.map(({ name, url, pipelineId }) => ({
    name,
    ...(url === undefined ? {} : { url }),
    ...(pipelineId === undefined ? {} : { pipelineId }),
  }));
}

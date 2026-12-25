import type { RepoConfig } from "../../config/types.js";
import { TransientError } from "../../core/types.js";
import type { CheckRun, CodeHost, PullRequest } from "../../forge/types.js";
import { currentChecks } from "../../forge/types.js";
import {
  byNameOrder,
  checksVerdict,
  matchesGlob,
  resolveRequired,
} from "../../pipeline/checks/index.js";
import type { ChecksVerdict } from "../../pipeline/checks/index.js";
import type { UnboundCheck } from "../../pipeline/gate/index.js";
import type { FailingCheck } from "../../pipeline/handlers/fixPorts.js";
import type { Readable } from "../../pipeline/types.js";
import { toChecksConfig } from "./loop.js";

/** Counts required checks that have not reported yet as waited for. Pure. */
function awaitUnreported(result: ChecksVerdict): ChecksVerdict {
  const late = result.absent.filter((check) => check.detail !== "unbound");
  if (late.length === 0) return result;
  return {
    ...result,
    ...(result.reason === "checks-missing"
      ? { verdict: "pending" as const, reason: "checks-not-reported" }
      : {}),
    waiting: [...result.waiting, ...late].sort(byNameOrder),
    absent: result.absent.filter((check) => check.detail === "unbound"),
  };
}

/**
 * The verdict on the required checks of a commit, from results read just now. Pure.
 *
 * Invariant: the only evaluation of required checks. Whoever needs to know
 * what is red asks here, so no two parts of Hail can disagree about it.
 *
 * What is required is the union of what the forge marks as required and what
 * the configuration names. A named check that has not reported at this commit
 * is `pending` and listed under `waiting`: it may still start, and
 * `allow_no_checks` is about a repository that names no check. Only a check
 * that waiting cannot bring (it names no producer) stays `missing`.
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
  return awaitUnreported(checksVerdict(runs, required, headSha, settings));
}

/**
 * The checks that name no producer, with the ids that reported a result
 * under the name at `head`, each id once. Pure. A pattern is matched as the
 * requirement itself is.
 */
export function unboundChecks(
  absent: ChecksVerdict["absent"],
  runs: Readable<readonly CheckRun[]>,
  head: string,
): UnboundCheck[] {
  const here = runs.ok ? runs.value.filter((run) => run.headSha === head) : [];
  return absent
    .filter((check) => check.detail === "unbound")
    .map(({ name }) => {
      const ids = here.filter((run) => matchesGlob(name, run.name)).map((run) => run.sourceId);
      return { name, reportedBy: [...new Set(ids.filter((id) => id !== undefined))].sort() };
    });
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

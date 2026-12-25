import type { RepoConfig } from "../../config/types.js";
import { TransientError } from "../../core/types.js";
import type { CheckRun, CodeHost, PullRequest, RepoRef } from "../../forge/types.js";
import { currentChecks } from "../../forge/types.js";
import { byNameOrder, checksVerdict, resolveRequired } from "../../pipeline/checks/index.js";
import type { ChecksVerdict } from "../../pipeline/checks/index.js";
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
  return verdict.failing.map(toFailing);
}

function toFailing(check: Pick<CheckRun, "name" | "url" | "pipelineId">): FailingCheck {
  const { name, url, pipelineId } = check;
  return {
    name,
    ...(url === undefined ? {} : { url }),
    ...(pipelineId === undefined ? {} : { pipelineId }),
  };
}

/**
 * The checks that failed on a commit a merge queue built, read now.
 *
 * Invariants: the required ones where one of them is known to have failed,
 * otherwise every check that failed or ran out of time: what a queue requires
 * is not always marked on its commit. A cancelled check has not failed; a
 * queue that is rebuilt cancels them too. A commit without any result throws,
 * because a queue may test several entries on the commit of the last one.
 */
export async function failingQueueChecks(
  host: Pick<CodeHost, "checks">,
  repo: RepoConfig,
  ref: RepoRef,
  commit: string,
): Promise<readonly FailingCheck[]> {
  const runs = currentChecks(await host.checks.atCommit(ref, commit), commit);
  if (runs.length === 0) throw new Error("no check reported at the commit of the merge queue");
  const required = requiredChecksOf(repo, commit, { ok: true, value: runs }).failing.filter(
    ({ state }) => state !== "cancelled",
  );
  if (required.length > 0) return required.map(toFailing);
  return runs
    .filter(({ conclusion }) => conclusion === "failure" || conclusion === "timed_out")
    .map(toFailing);
}

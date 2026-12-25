import type { RepoConfig } from "../../config/types.js";
import type { CheckRun, RequiredChecks } from "../../forge/types.js";
import { byNameOrder, checksVerdict, resolveRequired } from "../../pipeline/checks/index.js";
import type { ChecksVerdict, RequiredSpec } from "../../pipeline/checks/index.js";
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
 * Refuses when the host's rules are partly unreadable and Hail's account may
 * bypass them: the host would then not stop the merge either. A failed check
 * stays the answer, because it has its own way on. Pure.
 */
function refuseUnseenBypass(result: ChecksVerdict, host: RequiredChecks | null): ChecksVerdict {
  const bypass = host?.unread?.mayBypass === true;
  if (!bypass || result.verdict === "red" || result.verdict === "unreadable") return result;
  return { ...result, verdict: "missing", reason: "required-unread-bypass" };
}

/**
 * The verdict on the required checks of a commit, from results read just now. Pure.
 *
 * Invariant: the only evaluation of required checks. Whoever needs to know
 * what is red asks here, so no two parts of Hail can disagree about it.
 *
 * What is required is the union of what the forge requires for the base
 * branch (`host`), what it marks as required on a result, and what the
 * configuration names. `host` is null where the forge cannot tell or the
 * configuration says not to ask. What the forge could not show is not
 * required here, because the forge still refuses the merge itself, unless
 * Hail's account may bypass its rules. A required check that has not reported at this commit
 * is `pending` and listed under `waiting`: it may still start, and
 * `allow_no_checks` is about a repository that names no check. Only a check
 * that waiting cannot bring (it names no producer) stays `missing`.
 */
export function requiredChecksOf(
  repo: RepoConfig,
  headSha: string,
  runs: Readable<readonly CheckRun[]>,
  host: Readable<RequiredChecks> | null = null,
): ChecksVerdict {
  const settings = toChecksConfig(repo);
  const reported = runs.ok ? runs.value : [];
  const marked: readonly RequiredSpec[] = repo.checks.use_branch_protection
    ? reported.filter((run) => run.required === true)
    : [];
  const stated = host?.ok === true ? host.value : null;
  const listed = (stated?.checks ?? []).map((check) => ({ ...check, byHost: true as const }));
  const forgeRequired =
    host?.ok === false ? host : ({ ok: true, value: [...marked, ...listed] } as const);
  const required = resolveRequired({ forgeRequired, reported, config: settings });
  const verdict = awaitUnreported(checksVerdict(runs, required, headSha, settings));
  return refuseUnseenBypass(verdict, stated);
}

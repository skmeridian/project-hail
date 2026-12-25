import type { RepoConfig } from "../../config/types.js";
import { TransientError } from "../../core/types.js";
import type {
  CheckRun,
  CodeHost,
  PullRequest,
  RequiredChecks,
  RulesLeftToHost,
} from "../../forge/types.js";
import { currentChecks } from "../../forge/types.js";
import { byNameOrder, checksVerdict, resolveRequired } from "../../pipeline/checks/index.js";
import type { ChecksVerdict, RequiredSpec } from "../../pipeline/checks/index.js";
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
 * Refuses while some of the host's rules are unread, unless the host said
 * that Hail's account cannot bypass them. The host stops a merge that breaks
 * a rule only for an account that is bound by it, and "not known" is not
 * "bound". A failed check stays the answer, because it has its own way on,
 * and so does a read that is to be repeated. Pure.
 */
function refuseUnread(result: ChecksVerdict, host: RequiredChecks | null): ChecksVerdict {
  const unread = host?.unread ?? null;
  if (unread === null || unread.mayBypass === false) return result;
  if (result.verdict === "red" || result.verdict === "unreadable") return result;
  return { ...result, verdict: "missing", reason: "required-unread" };
}

/**
 * Refuses while the host has a rule Hail read and cannot evaluate. Here too a
 * failed check and a read that is to be repeated stay the answer. Pure.
 */
function refuseUnevaluated(result: ChecksVerdict, host: RequiredChecks | null): ChecksVerdict {
  const rules = host?.unevaluated ?? [];
  if (rules.length === 0 || result.reason === "required-unread") return result;
  if (result.verdict === "red" || result.verdict === "unreadable") return result;
  const workflow = rules.some((rule) => rule.kind === "workflow");
  return { ...result, verdict: "missing", reason: workflow ? "required-workflow" : "unknown-rule" };
}

/** The rules left to the host that Hail's account may be able to bypass. Pure. */
export function bypassable(host: RequiredChecks | null): readonly RulesLeftToHost[] {
  return (host?.leftToHost ?? []).filter(
    (left) => left.rules.length > 0 && left.mayBypass !== false,
  );
}

/**
 * Refuses while a rule about merges is left to the host and the host has not
 * said that Hail's account is bound by it: Hail could merge around a required
 * approval or a merge queue, and nobody would stop it. An earlier refusal, a
 * failed check and a read that is to be repeated stay the answer. Pure.
 */
function refuseBypass(result: ChecksVerdict, host: RequiredChecks | null): ChecksVerdict {
  if (bypassable(host).length === 0) return result;
  if (result.verdict !== "green" && result.verdict !== "pending") return result;
  return { ...result, verdict: "missing", reason: "host-rules-bypass" };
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
 * configuration says not to ask. Rules the forge could not show end in a
 * refusal, whatever the configuration names, because nobody knows what they
 * ask for; only an account the forge says is bound by them may go on, since
 * the forge then refuses the merge itself. A rule Hail read and cannot
 * evaluate refuses too, and so does one that is left to the forge unless the
 * account is bound by it. A required check that has not reported at this commit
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
  return refuseBypass(refuseUnevaluated(refuseUnread(verdict, stated), stated), stated);
}

/**
 * The required checks that fail at the head of `pull`, read now.
 *
 * Invariant: an empty list means the checks were read and none has failed.
 * What cannot be read or judged throws. A check that is still running or
 * never reported has not failed: the gate waits for it. What the code host
 * requires counts as it does for the gate; of rules the host did not show,
 * nothing is known here, and the gate refuses for them.
 */
export async function failingChecksAt(
  host: Pick<CodeHost, "checks">,
  repo: RepoConfig,
  pull: PullRequest,
): Promise<readonly FailingCheck[]> {
  const { headSha } = pull;
  const runs = currentChecks(await host.checks.atCommit(pull.ref.repo, headSha), headSha);
  const stated = repo.checks.use_branch_protection
    ? await host.checks.requiredFor?.(pull.ref.repo, pull.baseBranch)
    : undefined;
  const required = stated === undefined ? null : ({ ok: true, value: stated } as const);
  const verdict = requiredChecksOf(repo, headSha, { ok: true, value: runs }, required);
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

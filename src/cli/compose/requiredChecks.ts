import type { RepoConfig } from "../../config/types.js";
import { TransientError } from "../../core/types.js";
import type { CheckRun, CodeHost, PullRequest } from "../../forge/types.js";
import type { RepoRef, RequiredChecks, UnreadRules } from "../../forge/types.js";
import { currentChecks } from "../../forge/types.js";
import { isBound } from "../../pipeline/gate/hostRules.js";
import {
  byNameOrder,
  checksVerdict,
  matchesGlob,
  resolveRequired,
} from "../../pipeline/checks/index.js";
import type { ChecksVerdict, RequiredSpec } from "../../pipeline/checks/index.js";
import type { UnboundCheck } from "../../pipeline/gate/index.js";
import { comparedBase } from "../../pipeline/handlers/baseFacts.js";
import type { FailingCheck } from "../../pipeline/handlers/fixPorts.js";
import type { QueueCheckView, QueueChecks } from "../../pipeline/handlers/gateFacts.js";
import type { Readable } from "../../pipeline/types.js";
import { toChecksConfig } from "./loop.js";
import { ownCheckOf, withoutOwnCheck } from "./ownCheck.js";

/** Counts required checks that have not reported yet as waited for. Pure. */
function awaitUnreported(result: ChecksVerdict): ChecksVerdict {
  const lasting = result.absent.filter(({ detail }) => detail !== undefined);
  const late = result.absent.filter(({ detail }) => detail === undefined);
  if (late.length === 0) return result;
  return {
    ...result,
    ...(result.reason === "checks-missing"
      ? { verdict: "pending" as const, reason: "checks-not-reported" }
      : {}),
    waiting: [...result.waiting, ...late].sort(byNameOrder),
    absent: lasting,
  };
}

/**
 * The rules the host did not show and Hail may be able to bypass. Null: none.
 * The host stops a merge that breaks a rule only for an account that is bound
 * by it, and "not known" is not "bound". Pure.
 *
 * Invariant: the only judgement of that, for `checks-green` and `host-rules`.
 */
export function hiddenRules({ unread }: RequiredChecks): readonly UnreadRules[] | null {
  return unread === null || isBound(unread) ? null : unread.parts;
}

/**
 * Refuses while some of the host's rules are hidden from Hail. A failed check stays the answer, because it has its own way on,
 * and so does a read that is to be repeated. Pure.
 */
function refuseUnread(result: ChecksVerdict, host: RequiredChecks | null): ChecksVerdict {
  if (host === null || hiddenRules(host) === null) return result;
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

/**
 * What counts of the host's answer when the configuration leaves out the
 * host's required checks: a workflow the host requires is one of them. Parts
 * that were not read and rules of an unknown kind stay, because either may be
 * about the merge itself. Pure.
 */
function withoutChecks(host: RequiredChecks): RequiredChecks {
  const unevaluated = (host.unevaluated ?? []).filter((rule) => rule.kind !== "workflow");
  return { ...host, checks: [], unevaluated };
}

/**
 * The verdict on the required checks of a commit, from results read just now. Pure.
 *
 * Invariant: the only evaluation of required checks. Whoever needs to know
 * what is red asks here, so no two parts of Hail can disagree about it.
 *
 * What is required is the union of what the forge requires for the base
 * branch (`host`), what it marks as required on a result, and what the
 * configuration names. `host` is null where the forge cannot tell. With
 * `checks.use_branch_protection: false` the forge's checks do not count, and
 * everything else it answered does. Rules the forge could not show end in a
 * refusal, whatever the configuration names, because nobody knows what they
 * ask for; only an account the forge says is bound by them may go on, since
 * the forge then refuses the merge itself. A rule Hail read and cannot
 * evaluate refuses too. Rules about the merge itself are the gate condition
 * `host-rules`. A required check that has not reported at this commit
 * is `pending` and listed under `waiting`: it may still start, and
 * `allow_no_checks` is about a repository that names no check. Only a check
 * that waiting cannot bring (it names no producer, or its producer ran another
 * version of the workflow file) stays `missing`.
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
  const counted = repo.checks.use_branch_protection;
  const answer = host?.ok === true ? host.value : null;
  const stated = answer === null || counted ? answer : withoutChecks(answer);
  const listed = (stated?.checks ?? []).map((check) => ({ ...check, byHost: true as const }));
  const forgeRequired =
    host?.ok === false ? host : ({ ok: true, value: [...marked, ...listed] } as const);
  const required = resolveRequired({ forgeRequired, reported, config: settings });
  const verdict = awaitUnreported(checksVerdict(runs, required, headSha, settings));
  return refuseUnevaluated(refuseUnread(verdict, stated), stated);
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
  const compared = comparedBase(pull.baseBranch, repo.merge.base_branches);
  const runs = currentChecks(await host.checks.atCommit(pull.ref.repo, headSha, compared), headSha);
  const stated = repo.checks.use_branch_protection
    ? await host.checks.requiredFor?.(pull.ref.repo, pull.baseBranch)
    : undefined;
  const required = stated === undefined ? null : ({ ok: true, value: stated } as const);
  const left = withoutOwnCheck(await ownCheckOf(host, repo), {
    ...{ repo, runs: { ok: true, value: runs } },
    host: required,
  });
  const verdict = requiredChecksOf(left.repo, headSha, left.runs, left.host);
  if (verdict.verdict === "unreadable") {
    const text = `the required checks could not be judged (${verdict.reason})`;
    throw verdict.transient === true ? new TransientError(text) : new Error(text);
  }
  return verdict.failing.map(toFailing);
}

function toFailing(
  check: Pick<CheckRun, "name" | "url" | "pipelineId" | "annotationsId">,
): FailingCheck {
  const { name, url, pipelineId, annotationsId } = check;
  return {
    name,
    ...(url === undefined ? {} : { url }),
    ...(pipelineId === undefined ? {} : { pipelineId }),
    ...(annotationsId === undefined ? {} : { annotationsId }),
  };
}

const producer = ({ sourceId }: Pick<CheckRun, "sourceId">) =>
  sourceId === undefined ? {} : { sourceId };

/** With its producer: at another commit, the same name from somebody else is another check. */
const named = (check: Parameters<typeof toFailing>[0] & Pick<CheckRun, "sourceId">) => ({
  ...toFailing(check),
  ...producer(check),
});

/**
 * The checks on a commit a merge queue built, read now.
 *
 * Invariants: `failed` names the required ones where one of them is known to
 * have failed and the rules of `baseBranch` could be read in full, otherwise
 * every check that failed or ran out of time. So a required check that failed
 * is never left out because a rule could not be seen. A cancelled check has
 * not failed; a queue that is rebuilt cancels them too. A commit without any
 * result but Hail's own throws, because a queue may test several entries on the commit of
 * the last one.
 */
export async function queueChecksAt(
  host: Pick<CodeHost, "checks">,
  repo: RepoConfig,
  ref: RepoRef,
  commit: string,
  baseBranch: string,
): Promise<QueueChecks> {
  const compared = comparedBase(baseBranch, repo.merge.base_branches);
  const runs = currentChecks(await host.checks.atCommit(ref, commit, compared), commit);
  const stated = repo.checks.use_branch_protection
    ? await host.checks.requiredFor?.(ref, baseBranch).catch(() => null)
    : undefined;
  const known = stated === undefined || (stated !== null && stated.unread === null);
  const rules = known && stated !== undefined ? ({ ok: true, value: stated } as const) : null;
  // Hail's own check is no test: neither a failed one, nor one that still runs.
  const left = withoutOwnCheck(await ownCheckOf(host, repo), {
    ...{ repo, runs: { ok: true, value: runs }, host: rules },
  });
  const others = left.runs.ok ? left.runs.value : [];
  if (others.length === 0) throw new Error("no check reported at the commit of the merge queue");
  const running = others.some(({ status }) => status !== "completed");
  // Each check's own result. A workflow run can be cancelled although a test failed.
  const checks = others.flatMap((run): QueueCheckView[] => {
    const state =
      run.status !== "completed"
        ? "pending"
        : run.conclusion === "success"
          ? "passed"
          : run.conclusion === "failure" || run.conclusion === "timed_out"
            ? "failed"
            : run.conclusion === "cancelled" || run.conclusion === "skipped"
              ? "cancelled"
              : null;
    return state === null ? [] : [{ name: run.name, state, ...producer(run) }];
  });
  const required = requiredChecksOf(left.repo, commit, left.runs, left.host).failing.filter(
    ({ state }) => state !== "cancelled",
  );
  if (known && required.length > 0) return { failed: required.map(named), running, checks };
  const failed = others
    .filter(({ conclusion }) => conclusion === "failure" || conclusion === "timed_out")
    .map(named);
  return { failed, running, checks };
}

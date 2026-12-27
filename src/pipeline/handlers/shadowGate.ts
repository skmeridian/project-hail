/**
 * The merge gate at a commit of shadow mode: what a live run would have
 * decided had the stored fix been pushed. It asks the repository's one gate,
 * and says which facts cannot exist for a commit the code host never saw.
 */
import type { NewJob } from "../../core/types.js";
import type { ApprovalSummary } from "../../forge/types.js";
import { RateLimitedError } from "../../core/types.js";
import { KILL_SWITCH_REASON } from "../../core/killSwitch.js";
import { openPush } from "../gate/hostRules.js";
import { DEFAULT_WAIT_EXPIRY_MS } from "../gate/inputs.js";
import type { GateInputs, HostRules } from "../gate/inputs.js";
import { UNIVERSAL_PREDICATES } from "../gate/predicates.js";
import { gateBlockedNotice } from "../notices.js";
import { retryAtOf } from "../types/snapshot.js";
import { readable, unreadable } from "../types.js";
import type { Blocker, Notice, PrSnapshot, Readable } from "../types.js";
import { markFinished } from "./finished.js";
import { readGateFacts } from "./gateFacts.js";
import type { GateFacts } from "./gateFacts.js";
import { COMMENT_LOOK_MS, NEW_COMMENTS, ROLE_LOOK_MS, ROLE_UNREAD } from "./newComments.js";
import { DECLINE_SOURCE } from "./reviewAtHead.js";
import { leftBehind, stillUnpushed, unpushedCommitOf } from "./reviewSubject.js";
import {
  judge,
  orUndecided,
  recordDecision,
  reviewsUsed,
  UndecidedError,
} from "./shadowDecision.js";
import type { DecisionTarget } from "./shadowDecision.js";
import {
  acceptedAt,
  COMMIT_GONE,
  firstShadowCommit,
  newestUnpushedAt,
  shadowStop,
  unpushedReviewJob,
  unpushedScan,
  wouldResolve,
} from "./shadowLoop.js";
import { recordFailedUnpushedScan, unpushedVulns } from "./shadowVulns.js";
import type { UnpushedVulns } from "./shadowVulns.js";
import { gateMissing } from "./stageKit.js";
import type { StageOutcome, StageTarget } from "./stageKit.js";

/** The commit is not on the code host, so nothing there can say anything about it. */
export const NOT_AVAILABLE = "not-available-for-an-unpushed-commit";
/** Hail could find out on this host, and nothing here does it. */
export const NOT_RUN = "not-run-for-an-unpushed-commit-yet";

/** The vulnerability check of the commit was tried and did not complete. */
export const CHECK_FAILED = "vulnerability-check-failed";

const UNIVERSAL: ReadonlySet<string> = new Set(UNIVERSAL_PREDICATES.map(({ id }) => id));
/**
 * The universal conditions for which this file knows what becomes of their
 * facts at a commit that was not pushed. Whoever adds a condition to the gate
 * decides here too; until then a pass of it proves nothing for this commit.
 *
 * A condition may stand here only when `factsAt` carries its facts over,
 * replaces them or names them as missing. One that is listed without them
 * passes in silence, because the gate sees no fact against it. A test holds
 * this list to that: it makes each condition unmet once and looks for it in
 * the decision.
 */
export const DECIDED_CONDITIONS: ReadonlySet<string> = new Set([
  ...["trusted-author", "consent", "open", "hold", "human-review", "review-policy"],
  ...["approval-at-head", "external-review", "threads-resolved", "pending-instruction"],
  ...["checks-green", "secrets-clean", "vulns-within-policy", "lost-base-changes"],
  ...["mergeable", "budget"],
  ...["host-rules", "base-branch"],
]);
/** Verdicts that rest on the configuration or on the rules of the base branch, and so hold for every commit. */
const CHECKS_BY_RULE: readonly string[] = [
  ...["no-checks-allowed", "no-checks-configured", "required-unbound"],
  ...["required-unread", "required-workflow", "unknown-rule"],
  // Hail pushes no change to a workflow file, so its commit would run the same version.
  "checks-other-workflow",
];

/** What the gate is asked about a commit of shadow mode. */
interface UnpushedFacts {
  readonly snapshot: PrSnapshot;
  readonly inputs: GateInputs;
  /** Conditions without a fact, by predicate id, with the reason. */
  readonly missing: ReadonlyMap<string, string>;
  readonly resolvedByFix: number;
}

/**
 * Every fact that is read now from the pull request, or the error that brings
 * the job back.
 *
 * Invariant: a read that failed for the moment is no decision. It is never
 * put among the facts that cannot exist.
 */
function requireFacts({ snapshot, inputs }: GateFacts): void {
  const { pr, consent, bodyTrust, approval, mergeability, threads, budgets } = snapshot;
  const { base, newComments, pendingInstruction } = inputs;
  const instruction = pendingInstruction.ok ? newComments : pendingInstruction;
  const { hostRules } = inputs.checks;
  const reads: Readonly<Record<string, Readable<unknown>>> = {
    ...{ pr, consent, hold: bodyTrust, "human-review": approval, mergeable: mergeability },
    ...{ "threads-resolved": threads, budget: budgets, "pending-instruction": instruction },
    "host-rules": hostRules.state === "unread" ? hostRules.cause : readable(null),
    "base-branch": base,
  };
  const failed = Object.entries(reads).find(([, read]) => !read.ok);
  if (failed === undefined) return;
  const retryAt = retryAtOf(Object.values(reads));
  if (retryAt !== null) throw new RateLimitedError("shadow gate: rate-limited", retryAt);
  const [condition] = failed;
  throw new UndecidedError(`shadow gate: ${condition} is unreadable`, {
    ...{ condition, reason: "unreadable" },
  });
}

/**
 * The code host's rules as they stand for a commit that was not pushed: the
 * rules are the branch's, and whoever pushed the head has not pushed this
 * commit. Pure.
 */
function rulesAt(rules: HostRules): HostRules {
  return rules.state === "read" ? { ...rules, unpushed: true } : rules;
}

/**
 * The approvals as they stand for such a commit: none, because an approval is
 * for the commit it names. A request for changes outlives a push. Pure.
 */
function approvalAt({ state, approvers }: ApprovalSummary): ApprovalSummary {
  const standing = approvers.filter((record) => record.state === "changes_requested");
  if (state === "none" || state === "changes_requested") return { state, approvers: standing };
  return { state: "review_required", approvers: standing };
}

/** The facts with what the vulnerability check says about the commit. Pure. */
function withVulns(facts: UnpushedFacts, vulns: UnpushedVulns): UnpushedFacts {
  const missing = new Map(facts.missing);
  if (vulns.kind !== "known") {
    missing.set("vulns-within-policy", vulns.kind === "failed" ? CHECK_FAILED : NOT_RUN);
    return { ...facts, missing };
  }
  const vulnerabilities = { ...facts.inputs.vulnerabilities, outcome: vulns.outcome };
  return { ...facts, inputs: { ...facts.inputs, vulnerabilities } };
}

/**
 * The facts read at the pull request, with everything about its head replaced
 * by what is known of `commit`. The vulnerability check is left unread, for
 * {@link withVulns}.
 */
async function factsAt(
  at: DecisionTarget,
  commit: string,
  read: GateFacts,
): Promise<UnpushedFacts> {
  const { deps, scope, threadKey } = at;
  const { snapshot, inputs } = read;
  const { verifiedFixes, settledReplies, ...replyAuthors } = inputs.replyAuthors;
  const missing = new Map([["external-review", NOT_AVAILABLE]]);

  // `requireFacts` ended the job when the pull request could not be read.
  const history = snapshot.pr.ok ? await deps.verdicts.history(threadKey) : [];
  const branch = snapshot.pr.ok ? snapshot.pr.value.baseBranch : "";
  const review = newestUnpushedAt(history, commit, branch);
  const accepted = review !== null && (await acceptedAt(deps, scope, threadKey, commit));
  const internal = accepted
    ? { ...review, source: DECLINE_SOURCE, verdict: "pass" as const }
    : review;

  const first = await firstShadowCommit(deps, scope, threadKey, at.head);
  const threads = snapshot.threads.ok ? snapshot.threads.value : [];
  const open: (typeof threads)[number][] = [];
  for (const thread of threads) {
    const earned =
      !thread.resolved &&
      first !== null &&
      (await wouldResolve(deps, scope, threadKey, first, thread.id));
    if (!earned) open.push(thread);
  }

  const checksHold = CHECKS_BY_RULE.includes(inputs.checks.reason ?? "");
  if (!checksHold) missing.set("checks-green", NOT_AVAILABLE);
  // A secret in a commit that is pushed already stays there, whatever the fix does.
  const pushed = inputs.secrets.outcome;
  const known = pushed === "blocked" || pushed === "not-scanned";
  const secrets = known ? pushed : await unpushedScan(deps, scope, threadKey, commit);
  if (secrets === null) missing.set("secrets-clean", NOT_RUN);
  // The comparison is of the pushed pull request. This commit has not been compared.
  missing.set("lost-base-changes", NOT_RUN);

  return {
    snapshot: {
      ...snapshot,
      // Nobody approved this commit, so no change of the base voided an approval of it.
      voided: undefined,
      pr: snapshot.pr.ok ? readable({ ...snapshot.pr.value, headSha: commit }) : snapshot.pr,
      approval: snapshot.approval.ok
        ? readable(approvalAt(snapshot.approval.value))
        : snapshot.approval,
      checks: unreadable(),
      threads: snapshot.threads.ok ? readable(open) : snapshot.threads,
      internalVerdict: readable(internal),
      // A verdict for the pushed head says nothing about this commit, and nobody can be asked.
      externalVerdict: unreadable(),
    },
    inputs: {
      ...inputs,
      replyAuthors: {
        ...replyAuthors,
        // Measured on another commit; this one is built on it, so it has the fix in its history.
        ...(verifiedFixes === undefined
          ? {}
          : { verifiedFixes: verifiedFixes.map((fix) => ({ ...fix, at: "contained" as const })) }),
        ...(settledReplies === undefined
          ? {}
          : {
              settledReplies: settledReplies.map((one) => ({ ...one, at: "contained" as const })),
            }),
      },
      checks: {
        ...(checksHold ? inputs.checks : { verdict: "unreadable" }),
        ...{ head: commit, hostRules: rulesAt(inputs.checks.hostRules) },
      },
      secrets: { head: commit, outcome: secrets ?? "unreadable" },
      vulnerabilities: { head: commit, outcome: "unreadable" },
      baseChanges: { head: commit, outcome: "pending" },
      headSince: null,
    },
    missing,
    resolvedByFix: threads.length - open.length,
  };
}

/**
 * One blocker as it counts for an unpushed commit. Pure.
 *
 * Invariants: a condition without a fact is an open condition and never a
 * pass; a wait or a retry on a fact that does exist is no decision, so the
 * job comes back; whatever refuses still refuses.
 */
export function standing(blocker: Blocker, missing: ReadonlyMap<string, string>): Blocker {
  const { predicate, reason, stop } = blocker;
  const open = (code: string): Blocker => ({
    ...{ predicate, reason: code, message: blocker.message, stop: "park" },
  });
  const why = missing.get(predicate);
  if (why !== undefined) return open(why);
  if (stop === "route" && blocker.routeTo === "run.update-branch") return open(reason);
  if (stop !== "wait" && stop !== "retry") return blocker;
  // The optional rules read the files and commits of the head, which nobody can list for this one.
  if (!UNIVERSAL.has(predicate)) return open(NOT_AVAILABLE);
  throw new UndecidedError(`shadow gate: ${reason}`, { condition: predicate, reason });
}

/**
 * An open condition for each universal one that passed and that nobody has
 * decided about here: the fact it rests on may be one this file left out. Pure.
 */
export function undecidedConditions(
  found: readonly Blocker[],
  ids: Iterable<string> = UNIVERSAL,
): Blocker[] {
  const blocked = new Set(found.map(({ predicate }) => predicate));
  return [...ids]
    .filter((id) => !DECIDED_CONDITIONS.has(id) && !blocked.has(id))
    .map((predicate) => ({
      ...{ predicate, reason: NOT_AVAILABLE, stop: "park" },
      message: "Hail does not know this condition for a commit that was not pushed.",
    }));
}

/** What the merge step alone would add: the operator's stop, and a mode in which Hail does not merge. */
function mergeBlockers(stopped: boolean, mode: string): Blocker[] {
  const own = (predicate: string, reason: string, message: string, stop: "refuse" | "park") => ({
    ...{ predicate, reason, message, stop },
  });
  const byHand = mode === "manual" || mode === "dry-run";
  return [
    ...(stopped
      ? [own(KILL_SWITCH_REASON, KILL_SWITCH_REASON, "An operator stopped all merging.", "refuse")]
      : []),
    ...(byHand ? [own("merge-mode", mode, "Hail does not merge in this mode.", "park")] : []),
  ];
}

/**
 * Decides on the commit of shadow mode that the job names, and records it as
 * the pull request's row.
 *
 * Invariants:
 * - The decision is the last step of the chain: no job, no review and no
 *   merge follows it, and nothing is written to the code host. It is made
 *   once the vulnerability check has a result or has failed; that job wakes it.
 * - The commit counts only while the repository is in shadow mode and the
 *   pull request's head is the one the chain started from, read again after
 *   the facts. Otherwise the pull request itself is planned again.
 * - It is never `would-merge`: at least one fact about the commit is missing
 *   wherever the configuration asks for it, and the record names it.
 */
export async function decideUnpushed(
  target: DecisionTarget & { readonly scope: StageTarget },
): Promise<StageOutcome> {
  const { deps, ctx, scope, threadKey } = target;
  const { pull } = scope;
  const scene = { ctx, scope, threadKey, settings: { stages: deps.stages(scope.repo) } };
  const commit = unpushedCommitOf(scene, pull);
  if (commit !== null && typeof commit !== "string") return commit;
  if (commit === null || commit === "") return shadowStop(scene, pull, COMMIT_GONE);
  const at = { ...target, commit };
  return orUndecided(at, async () => {
    const read = await readGateFacts(deps, ctx, scope);
    requireFacts(read);
    const fresh = read.snapshot.pr;
    if (fresh.ok && !stillUnpushed(scene, fresh.value, pull.headSha)) {
      return leftBehind(scene, fresh.value);
    }
    const news = read.newComments;
    if (news?.waits === true && news.waitedMs < DEFAULT_WAIT_EXPIRY_MS) {
      const { dedupeKey, kind, payload } = ctx.job;
      const availableAt = new Date(
        deps.clock.now().getTime() + (news.unsure ? ROLE_LOOK_MS : COMMENT_LOOK_MS),
      );
      const again = { ...{ dedupeKey, kind, payload, threadKey }, availableAt };
      const [reason, summary] = news.unsure
        ? [ROLE_UNREAD, "a role that decides about an off could not be read"]
        : [NEW_COMMENTS, "Hail is reading new comments"];
      return {
        ...{ kind: "done", reason, summary },
        followUps: [...news.jobs, again],
      };
    }
    const known = await factsAt(at, commit, read);
    const { internalVerdict } = known.snapshot;
    if (scene.settings.stages.internal === "required" && internalVerdict.ok) {
      if (internalVerdict.value === null) {
        return next("no-verdict-at-head", unpushedReviewJob(threadKey, pull.headSha, commit));
      }
    }
    const checked = { scope, threadKey, pull, commit };
    await recordFailedUnpushedScan(deps, checked, ctx.job.payload);
    const vulns = await unpushedVulns(deps, checked, read.inputs.vulnerabilities.outcome);
    if (vulns.kind === "pending") return awaitScan(vulns.ask);
    const facts = withVulns(known, vulns);
    const rules = {
      ...{ head: commit, files: unreadable(), commits: unreadable(), waivers: unreadable() },
    };
    const setup = deps.gateFor(scope.repo, rules);
    if (setup === null)
      return gateMissing(ctx, "gate.skipped", threadKey, pull.headSha, scope.settings.tags.retry);
    const result = setup.gate.evaluate(facts.snapshot, facts.inputs);
    const found = result.kind === "blocked" ? result.blockers : [];
    const skip = found.find(({ stop }) => stop === "skip");
    if (skip !== undefined) {
      const left = {
        ...judge([skip]),
        ...reviewsUsed(facts.snapshot),
        onlyReplace: "any" as const,
      };
      await recordDecision(at, left);
      return { kind: "ignored", reason: skip.reason, summary: skip.message };
    }
    const stopped = await deps.facts.killSwitch();
    const push = openPush(facts.inputs.checks.hostRules);
    const blockers = [
      ...(push === null ? [] : [push]),
      ...found.map((blocker) => standing(blocker, facts.missing)),
      ...undecidedConditions(found),
      ...mergeBlockers(stopped, setup.merge.mode),
    ];
    const refusals = blockers.filter(({ stop }) => stop === "refuse");
    let notice: Notice | null = null;
    if (refusals.length > 0) {
      const context = { threadKey, head: pull.headSha, retryTag: scope.settings.tags.retry };
      const built = gateBlockedNotice(context, refusals);
      notice = setup.notice?.(built) ?? built;
    }
    const decision = judge(blockers, notice);
    await recordDecision(at, {
      ...{ ...decision, ...reviewsUsed(facts.snapshot), notice },
      resolvedByFix: facts.resolvedByFix,
      ...(vulns.kind === "known" && vulns.outcome !== "not-scanned"
        ? { vulnerabilities: { commit: vulns.scanned, outcome: vulns.outcome } }
        : {}),
    });
    await markFinished(deps, scope, threadKey, pull.headSha);
    return {
      kind: "done",
      reason: "shadow-decided",
      summary: `shadow mode: a live run ${decision.outcome.replaceAll("-", " ")}; nothing was sent`,
    };
  });
}

function next(reason: string, job: NewJob): StageOutcome {
  return { kind: "ignored", reason, summary: "the commit has no review yet", followUps: [job] };
}

/** The decision waits for the scan, whose job brings this one back. */
function awaitScan(ask: NewJob | null): StageOutcome {
  return {
    ...{ kind: "ignored", reason: "scan-first", summary: "the stored fix is scanned first" },
    ...(ask === null ? {} : { followUps: [ask] }),
  };
}

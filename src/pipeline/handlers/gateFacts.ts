import type { BudgetStatus } from "../../core/types.js";
import { RateLimited, currentChecks, isHostError } from "../../forge/types.js";
import type { CheckRun, PullRequest, RepoRef } from "../../forge/types.js";
import { toReadableConsent } from "../consent/index.js";
import type { Gate } from "../gate/evaluate.js";
import type { ChecksInput, GateInputs, ScanInput } from "../gate/inputs.js";
import type { MergeCapabilities, MergeConfig } from "../merge/types.js";
import { rateLimited, readable, unreadable } from "../types.js";
import type { BodyTrust, PrSnapshot, Readable } from "../types.js";

import type { Scope } from "./common.js";
import { readActivity, readChain } from "./externalChain.js";
import { headSince } from "./stageKit.js";
import type { StageDeps } from "./stageKit.js";

/**
 * The gate of one repository, built by composition: ONE predicate list (the
 * universal predicates, the policy plugins' and the optional rules', composed
 * outside the pipeline) bound to the gate settings with `gateForMerge`, plus
 * the merge policy. The gate handler and the merge executor use the same
 * object, so the merge re-checks exactly what the gate evaluated.
 */
export interface GateSetup {
  readonly gate: Gate;
  readonly merge: MergeConfig;
  readonly capabilities: MergeCapabilities;
}

/**
 * Results other modules compute, read through composition. Each call reads
 * now; none may answer from a cache kept across jobs. A source reports a
 * failure in its answer (`unreadable`) where the type allows and otherwise
 * throws, which fails closed.
 */
export interface GateFactSources {
  /** The checks module's verdict for the pull request's head, from the checks read just now. */
  checks(pr: PullRequest, runs: Readable<readonly CheckRun[]>): Promise<ChecksInput>;
  /** The security gate's scan outcomes for the head. */
  scans(pr: PullRequest): Promise<{ secrets: ScanInput; vulnerabilities: ScanInput }>;
  /** The budgets covering the thread and whether one of them stops it. */
  budget(threadKey: string): Promise<{ stopped: boolean; statuses: readonly BudgetStatus[] }>;
  /** Trust of the pull request body by its last editor, with its `Spec:` lines. Holds come from the hold store. */
  body(pr: PullRequest): Promise<Omit<BodyTrust, "holds">>;
  /** Stable account ids whose reply answers a review thread. */
  trustedIds(repo: RepoRef): readonly string[];
  /** Commits whose fix claim the host verified. Absent: none, so no "Fixed in" reply counts. */
  verifiedFixes?(threadKey: string): Promise<readonly string[]>;
  /** True when a trusted instruction is newer than the review. Queued fix work is checked by the handler. */
  pendingInstruction?(threadKey: string, head: string): Promise<boolean>;
  /** The operator's global stop for merges. */
  killSwitch(): Promise<boolean>;
}

/** The stage bundle plus what the gate and the merge decide from. */
export interface GateDeps extends StageDeps {
  /** The gate of a repository, or null when none is configured. */
  gateFor(repo: RepoRef): GateSetup | null;
  readonly facts: GateFactSources;
}

/**
 * Runs one read and says how it went. A rate limit keeps its reset time, a
 * transient failure propagates (the job is retried with backoff), and any
 * other failure is `unreadable`, which every predicate has a stated meaning
 * for. A failed read is never turned into a default value.
 */
export async function attempt<T>(read: () => Promise<T>): Promise<Readable<T>> {
  try {
    return readable(await read());
  } catch (error) {
    if (error instanceof RateLimited) return rateLimited(error.resetAt);
    if (isHostError(error, "rate_limited")) return rateLimited();
    if (isHostError(error, "transient")) throw error;
    return unreadable("unreadable", error instanceof Error ? error.name : "error");
  }
}

function failed<T>(read: Readable<unknown>): Readable<T> {
  if (read.ok) throw new TypeError("a readable value is not a failed read");
  return read;
}

/** Everything one gate decision uses, read in one pass. */
export interface GateFacts {
  readonly snapshot: PrSnapshot;
  /** `waitingSince` is null here; the handler fills it from its own record of the wait. */
  readonly inputs: GateInputs;
}

/**
 * Reads every fact of a gate decision fresh, from the code host and the
 * stores, immediately before the decision.
 *
 * Invariants:
 * - Nothing comes from a payload or from an earlier job.
 * - Each field carries its own readability; a read that failed is never
 *   replaced by a default.
 * - Verdicts are the ones recorded for exactly the head read here.
 * - Holds are the holds in force in the hold store; an unreadable store
 *   makes the body trust unreadable, which the gate treats as held.
 */
export async function readGateFacts(
  deps: GateDeps,
  scope: Scope,
  threadKey: string,
): Promise<GateFacts> {
  const { host, pr: ref, repo } = scope;
  const takenAt = deps.clock.now();
  const [pr, decision] = await Promise.all([
    attempt(() => host.prs.get(ref)),
    deps.readConsent(ref),
  ]);
  const consent = toReadableConsent(decision);
  const botId = deps.self(repo.forgeId).accountIds.find((id) => id !== "") ?? null;
  const replyAuthors = { botId, trustedIds: deps.facts.trustedIds(repo) };
  const budget = await attempt(() => deps.facts.budget(threadKey));
  const budgetInput = { stopped: !budget.ok || budget.value.stopped };
  const budgets: Readable<readonly BudgetStatus[]> = budget.ok
    ? readable(budget.value.statuses)
    : failed(budget);

  if (!pr.ok) {
    const none = failed<never>(pr);
    const scan: ScanInput = { head: "", outcome: "unreadable" };
    return {
      snapshot: {
        ref,
        threadKey,
        takenAt,
        pr: none,
        labels: none,
        consent,
        bodyTrust: none,
        approval: none,
        mergeability: none,
        checks: none,
        threads: none,
        activity: none,
        internalVerdict: none,
        externalVerdict: none,
        budgets,
      },
      inputs: {
        checks: { head: "", verdict: "unreadable" },
        secrets: scan,
        vulnerabilities: scan,
        budget: budgetInput,
        pendingInstruction: none,
        waitingSince: null,
        replyAuthors,
      },
    };
  }

  const pull = pr.value;
  const head = pull.headSha;
  const stages = deps.stages(repo);
  const chain = stages.external === "off" ? null : deps.externalReview(repo);
  const since = await headSince(deps, threadKey, head);
  const [approval, mergeability, checks, threads, bodyTrust, internalVerdict, activity] =
    await Promise.all([
      attempt(() => host.reviews.approvals(ref)),
      attempt(() => host.prs.mergeability(ref)),
      attempt(async () => currentChecks(await host.checks.atCommit(repo, head), head)),
      attempt(() => host.threads.list(ref)),
      attempt(async (): Promise<BodyTrust> => {
        const [body, holds] = await Promise.all([
          deps.facts.body(pull),
          deps.holds.active(threadKey),
        ]);
        return { ...body, holds: holds.map((hold) => hold.reason) };
      }),
      attempt(async () => {
        if (stages.internal === "off") return null;
        const rows = await deps.verdicts.atHead(threadKey, head);
        return rows.find((row) => row.source === "internal") ?? null;
      }),
      attempt(() => readActivity(deps, host, pull, threadKey)),
    ]);
  const externalVerdict = await attempt(async () => {
    if (chain === null) return null;
    if (!activity.ok) throw new Error("activity unreadable");
    const reading = await readChain({
      deps,
      target: scope,
      setup: chain,
      threadKey,
      activity: activity.value,
      headSince: since,
    });
    // Nobody was asked yet: that is "no review on record", which routes to the stage, not a wait.
    return reading.verdict.kind === "waiting" && reading.due.length > 0 ? null : reading.verdict;
  });

  const [checksInput, scans, pendingInstruction, verifiedFixes] = await Promise.all([
    deps.facts.checks(pull, checks),
    deps.facts.scans(pull),
    attempt(async () => {
      const fixing = await deps.jobs.list({
        threadKey,
        states: ["queued", "claimed"],
        kinds: ["run.fixer"],
      });
      if (fixing.length > 0) return true;
      return (await deps.facts.pendingInstruction?.(threadKey, head)) ?? false;
    }),
    deps.facts.verifiedFixes?.(threadKey).catch(() => []),
  ]);

  return {
    snapshot: {
      ref: pull.ref,
      threadKey,
      takenAt,
      pr,
      labels: readable(pull.labels),
      consent,
      bodyTrust,
      approval,
      mergeability,
      checks,
      threads,
      activity,
      internalVerdict,
      externalVerdict,
      budgets,
    },
    inputs: {
      checks: checksInput,
      secrets: scans.secrets,
      vulnerabilities: scans.vulnerabilities,
      budget: budgetInput,
      pendingInstruction,
      waitingSince: null,
      replyAuthors: { ...replyAuthors, ...(verifiedFixes === undefined ? {} : { verifiedFixes }) },
      headSince: since,
    },
  };
}

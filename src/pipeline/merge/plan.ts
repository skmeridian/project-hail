import { matchesAny } from "../checks/glob.js";
import { renderCommitMessage } from "./commitMessage.js";
import { mergeEligibility } from "./preconditions.js";
import type {
  BranchDeletion,
  MergeCapabilities,
  MergeConfig,
  MergeDecision,
  MergeFacts,
  MergePrFacts,
} from "./types.js";

/** The effect-store key of a merge: at most one per thread and head. */
export function mergeEffectKey(threadKey: string, head: string): string {
  return `${threadKey}:${head}:merge`;
}

/**
 * Whether the head branch is deleted after the merge.
 *
 * Invariants: a branch that another open pull request targets is never
 * deleted, and "could not find out" counts as "it is targeted"; a fork's
 * branch, the base branch and protected branches are never deleted.
 */
export function decideBranchDeletion(
  pr: Pick<MergePrFacts, "headBranch" | "baseBranch" | "headIsFork">,
  openPrsTargetingHead: MergeFacts["openPrsTargetingHead"],
  config: Pick<MergeConfig, "deleteBranch" | "protectedBranches">,
): BranchDeletion {
  if (!config.deleteBranch) return { delete: false, reason: "not-configured" };
  if (pr.headIsFork) return { delete: false, reason: "fork-branch" };
  if (pr.headBranch === pr.baseBranch) return { delete: false, reason: "is-base-branch" };
  if (matchesAny(config.protectedBranches, pr.headBranch)) {
    return { delete: false, reason: "protected-branch" };
  }
  if (!openPrsTargetingHead.ok) return { delete: false, reason: "dependents-unreadable" };
  if (openPrsTargetingHead.value !== 0)
    return { delete: false, reason: "has-dependent-pull-requests" };
  return { delete: true, reason: "safe" };
}

/**
 * Plans a merge from freshly read facts: a typed plan, or a typed refusal.
 *
 * Invariants:
 * - A plan is returned only when the gate passed for the expected head
 *   (`facts.eligibility`) and every merge-specific condition holds; a
 *   blocked gate result or an unreadable fact always yields a refusal.
 * - The plan names the expected head; the merge is valid for that commit only.
 * - The strategy is one the repository allows.
 * - The commit message contains no untrusted text.
 * - Planning writes nothing. `dry-run` and `manual` plans are plans too; the
 *   executor decides what each mode writes.
 */
export function planMerge(
  facts: MergeFacts,
  config: MergeConfig,
  capabilities: MergeCapabilities,
  now: Date,
): MergeDecision {
  const ctx = { facts, config, capabilities, now };
  const refused = mergeEligibility(ctx);
  if (refused !== null) return refused;
  // The preconditions established that the pull request is readable; this keeps the types honest.
  if (!facts.pr.ok) throw new TypeError("merge planned without a readable pull request");
  const pr = facts.pr.value;

  const writesMessage =
    config.mode !== "manual" && (config.strategy === "squash" || config.strategy === "merge");
  let commitTitle: string | null = null;
  let commitBody: string | null = null;
  if (writesMessage) {
    const message = renderCommitMessage(config, {
      number: pr.number,
      head: facts.expectedHead,
      baseBranch: pr.baseBranch,
      title: facts.title.ok ? facts.title.value : null,
    });
    if (!message.ok) {
      return {
        kind: "refusal",
        predicate: "commit-message",
        reason: "merge-config-invalid",
        stop: "refuse",
        notice: {
          kind: "config-invalid",
          threadKey: facts.threadKey,
          head: facts.expectedHead,
          reason: "merge-config-invalid",
          what: "The pull request was not merged.",
          why: `The merge commit message could not be built: ${message.problem}.`,
          actions: ["Ask the operator to correct the merge message templates."],
        },
      };
    }
    commitTitle = message.title;
    commitBody = message.body;
  }

  return {
    kind: "plan",
    mode: config.mode,
    strategy: config.mode === "manual" ? null : config.strategy,
    expectedHead: facts.expectedHead,
    effectKey: mergeEffectKey(facts.threadKey, facts.expectedHead),
    commitTitle,
    commitBody,
    deleteBranch: decideBranchDeletion(pr, facts.openPrsTargetingHead, config),
    headGuard: capabilities.headGuard,
  };
}

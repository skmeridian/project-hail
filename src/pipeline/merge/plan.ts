import { matchesAny } from "../checks/glob.js";
import { renderCommitMessage } from "./commitMessage.js";
import { mergeEligibility } from "./preconditions.js";
import type {
  BranchDeletion,
  BranchForecast,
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
 * What would become of the head branch once the pull request is merged.
 *
 * Invariants: a branch that another open pull request merges into or comes
 * from is never deleted, and "could not find out" counts as "it is used"; a
 * fork's branch, the default branch, the base branch, every branch Hail
 * merges into (`baseBranches`, exact names) and protected branches are never
 * deleted. The answer permits nothing: only {@link decideBranchDeletion} does.
 */
export function forecastBranchDeletion(
  pr: Pick<MergePrFacts, "headBranch" | "baseBranch" | "headIsFork">,
  use: MergeFacts["branchUse"],
  config: Pick<MergeConfig, "deleteBranch" | "protectedBranches" | "baseBranches">,
): BranchForecast {
  const keep = (reason: string): BranchForecast => ({ wouldDelete: false, reason });
  if (!config.deleteBranch) return keep("not-configured");
  if (pr.headIsFork) return keep("fork-branch");
  if (pr.headBranch === pr.baseBranch) return keep("is-base-branch");
  if (config.baseBranches.includes(pr.headBranch)) return keep("listed-base-branch");
  if (matchesAny(config.protectedBranches, pr.headBranch)) return keep("protected-branch");
  if (!use.ok) return keep("branch-use-unreadable");
  if (use.value.isDefault) return keep("is-default-branch");
  if (use.value.openInto !== 0) return keep("has-dependent-pull-requests");
  if (use.value.openFrom !== 0) return keep("has-other-pull-requests");
  return { wouldDelete: true, reason: "safe" };
}

/**
 * Whether the head branch is deleted now. `pr` is the pull request as read
 * directly before the deletion.
 *
 * Invariant: true only for a pull request that was read as merged at
 * `expectedHead`; deleting the branch of an open one would close it and
 * remove work. What could not be read is not deleted. Every rule of
 * {@link forecastBranchDeletion} holds as well.
 */
export function decideBranchDeletion(
  pr: MergeFacts["pr"],
  expectedHead: string,
  use: MergeFacts["branchUse"],
  config: Pick<MergeConfig, "deleteBranch" | "protectedBranches" | "baseBranches">,
): BranchDeletion {
  if (!pr.ok) return { delete: false, reason: "pull-request-unreadable" };
  if (pr.value.state !== "merged") return { delete: false, reason: "not-merged" };
  if (pr.value.headSha !== expectedHead) return { delete: false, reason: "merged-other-head" };
  const { wouldDelete, reason } = forecastBranchDeletion(pr.value, use, config);
  return { delete: wouldDelete, reason };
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
    baseBranch: pr.baseBranch,
    effectKey: mergeEffectKey(facts.threadKey, facts.expectedHead),
    commitTitle,
    commitBody,
    deleteBranch: forecastBranchDeletion(pr, facts.branchUse, config),
    headGuard: capabilities.headGuard,
  };
}

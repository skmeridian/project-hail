import type { HailConfig, RepoConfig, ReviewerConfig } from "../../config/types.js";
import { agentReviewersOf, externalFixerRule, reviewStagesOf } from "../../config/reviewStages.js";
import type { RoleSettings } from "../../pipeline/handlers/ports.js";
import type { ExternalAgentSettings } from "../../pipeline/handlers/stageKit.js";
import type { AgentReviewerSpec } from "../../reviewers/agent.js";
import { parseDuration } from "../../util/duration.js";
import { toRoleAssignment, toRoleSettings } from "./agentSettings.js";
import { bytes } from "./host.js";

/** A `reviewers.<id>` entry of type `agent`: an external reviewer that Hail runs itself. */
export type AgentReviewerConfig = Extract<ReviewerConfig, { readonly type: "agent" }>;

/** The role name under which every external agent review runs. Budgets and logs show it. */
export const EXTERNAL_AGENT_ROLE = "external";

const MINUTE_MS = 60_000;

const fixerRule = (repo: RepoConfig, reviewer: AgentReviewerConfig) =>
  externalFixerRule(reviewStagesOf(repo).external, reviewer.distinct_from_fixer);

/**
 * The reviewer definition of an agent reviewer.
 *
 * Where the author of a commit must not review it, the verdict refuses such a
 * review too, whatever ran. That is so for `distinct_from_fixer: require`,
 * and always while the repository's external review is required.
 */
export function toAgentReviewerSpec(
  id: string,
  reviewer: AgentReviewerConfig,
  repo: RepoConfig,
): AgentReviewerSpec {
  return {
    kind: "agent",
    id,
    independence: fixerRule(repo, reviewer) === "require" ? "different-runner" : "allow",
    policy: {
      maxSummonsPerHead: reviewer.max_summons_per_head,
      // 0: never silent. The external stage's own wait still ends it.
      silenceMinutes:
        reviewer.silence === undefined ? 0 : parseDuration(reviewer.silence) / MINUTE_MS,
      summonIdentity: "bot",
      autoReviewsOnPush: false,
      allowTimeBoundApproval: false,
    },
  };
}

/**
 * How the agent reviewers in a repository's chain are run, by reviewer id.
 * They get the internal review's prompt and its limit on the diff, and are
 * always read-only. Empty when the chain names none.
 */
export function toExternalAgents(
  config: HailConfig,
  repo: RepoConfig,
  reviewerTemplate: string,
): ReadonlyMap<string, ExternalAgentSettings> {
  const agents = new Map<string, ExternalAgentSettings>();
  for (const id of repo.external_review.reviewers) {
    const reviewer = config.reviewers[id];
    if (reviewer?.type !== "agent") continue;
    agents.set(id, {
      role: toRoleSettings(
        config,
        toRoleAssignment(EXTERNAL_AGENT_ROLE, "read-only", reviewer),
        reviewerTemplate,
        bytes(repo.review.max_diff_size),
        repo.instructions,
      ),
      notFixer: fixerRule(repo, reviewer),
      notReviewer: reviewer.distinct_from_reviewer,
    });
  }
  return agents;
}

/**
 * How each agent reviewer is run that a repository's external review uses.
 * Empty while the stage is off: then none of them runs.
 */
export function externalAgentsOf(
  config: HailConfig,
  repo: RepoConfig,
  reviewerTemplate: string,
): readonly RoleSettings[] {
  if (agentReviewersOf(config, repo).length === 0) return [];
  return [...toExternalAgents(config, repo, reviewerTemplate).values()].map(({ role }) => role);
}

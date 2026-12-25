import type { HailConfig, RepoConfig, ReviewerConfig } from "../../config/types.js";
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

/**
 * The reviewer definition of an agent reviewer.
 *
 * Only `distinct_from_fixer: require` makes the verdict itself refuse a
 * review by the commit's author. Under `prefer` such a review was allowed
 * because no other agent could run, and it counts.
 */
export function toAgentReviewerSpec(id: string, reviewer: AgentReviewerConfig): AgentReviewerSpec {
  return {
    kind: "agent",
    id,
    independence: reviewer.distinct_from_fixer === "require" ? "different-runner" : "allow",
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
      ),
      notFixer: reviewer.distinct_from_fixer,
      notReviewer: reviewer.distinct_from_reviewer,
    });
  }
  return agents;
}

import type { HailConfig, RepoConfig, RoleConfig } from "../../config/types.js";
import { estimateTokensFromChars } from "../../core/usage.js";
import type { AgentRepoSettings, RoleSettings } from "../../pipeline/handlers/ports.js";
import type { CapabilityProfile, RoleAssignment } from "../../runners/types.js";
import { parseDuration } from "../../util/duration.js";
import { bytes } from "./host.js";

/** Output tokens held for a run before it starts, on top of the largest prompt it may get. */
export const ESTIMATED_OUTPUT_TOKENS = 8_000;

/** Maps one configured role onto a runner assignment. The profile is the role's fixed one. */
export function toRoleAssignment(
  role: string,
  profile: CapabilityProfile,
  settings: RoleConfig,
): RoleAssignment {
  return {
    role,
    profile,
    runners: settings.agents,
    rotateEveryRounds: settings.rotate_every_rounds,
    failover: settings.failover,
    ...(settings.pinned === undefined ? {} : { pinned: settings.pinned }),
    ...(settings.min_enforcement === undefined ? {} : { minEnforcement: settings.min_enforcement }),
    ...(settings.model === undefined ? {} : { model: settings.model }),
    ...(settings.effort === undefined ? {} : { effort: settings.effort }),
  };
}

/**
 * How a role is run. The estimate errs high on purpose: it is held against
 * the budgets before the run and replaced by the real usage after it. The
 * time limits are the longest of the role's agents; each run gets the limits
 * of the agent that was chosen.
 */
export function toRoleSettings(
  config: HailConfig,
  assignment: RoleAssignment,
  template: string,
  maxDataChars: number,
): RoleSettings {
  const agents = [...assignment.runners, ...assignment.failover].flatMap(
    (id) => config.agents[id] ?? [],
  );
  return {
    assignment,
    template,
    maxDataChars,
    timeoutMs: Math.max(...agents.map((agent) => parseDuration(agent.timeout))),
    idleTimeoutMs: Math.max(...agents.map((agent) => parseDuration(agent.idle_timeout))),
    estimate: {
      inputTokens: estimateTokensFromChars(template.length + maxDataChars),
      outputTokens: ESTIMATED_OUTPUT_TOKENS,
      estimated: true,
    },
  };
}

/** How conflicts are resolved: the `resolve` role, else the `fix` role; null when neither names an agent. */
export function toResolverSettings(
  config: HailConfig,
  repo: RepoConfig,
  resolverTemplate: string,
): RoleSettings | null {
  const role = repo.roles.resolve ?? repo.roles.fix;
  if (role === undefined) return null;
  return toRoleSettings(
    config,
    toRoleAssignment("resolve", "workspace-write", role),
    resolverTemplate,
    bytes(repo.review.max_diff_size),
  );
}

/**
 * The agent settings of a repository. `review` is null when it names no
 * reviewing agent: no review is run, and its fixer still may.
 *
 * The configuration has no key for what happens to advisory findings, so
 * they are handed to the fixer, whose severities (`fixSeverities`) bound
 * what it acts on.
 */
export function toAgentRepoSettings(
  config: HailConfig,
  repo: RepoConfig,
  reviewerTemplate: string,
): AgentRepoSettings {
  const role = repo.roles.review;
  return {
    review:
      role === undefined
        ? null
        : toRoleSettings(
            config,
            toRoleAssignment("review", "read-only", role),
            reviewerTemplate,
            bytes(repo.review.max_diff_size),
          ),
    advisoryFindings: "fix",
    fixSeverities: repo.review.blocking_severities,
    distinctFromFixer: repo.review.distinct_from_fixer,
    maxAutoRetries: repo.review.max_unusable_results,
  };
}

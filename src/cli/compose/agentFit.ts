/**
 * Whether a known agent can do a role, for `hail config check`.
 * A path to an adapter spec is left alone: the worker judges that spec when it starts.
 * A direct agent is confined by the tool policy this process can see. Its
 * host-mediated sandbox is not assumed, and it cannot be given an effort:
 * `send_effort` is not a configuration key.
 */
import { formatPath, type ConfigIssue } from "../../config/errors.js";
import { agentReviewersOf } from "../../config/reviewStages.js";
import type { HailConfig, RoleConfig } from "../../config/types.js";
import type { AgentConfig } from "../../config/types.js";
import { BUNDLED_ADAPTERS } from "../../runners/adapters/index.js";
import { assignmentFor } from "../../runners/choice.js";
import { satisfiesEnforcement } from "../../runners/types.js";
import type {
  CapabilityProfile,
  Enforcement,
  LabelRule,
  RoleAssignment,
} from "../../runners/types.js";
import { toRoleAssignment } from "./agentSettings.js";

interface Use {
  readonly id: string;
  readonly effort?: string | undefined;
  /** A configured model was dropped for this stand-in, so the agent must name its own. */
  readonly needsOwnModel: boolean;
}

function known(agent: AgentConfig): boolean {
  return agent.type === "direct" || Object.hasOwn(BUNDLED_ADAPTERS, agent.adapter);
}

function offered(agent: AgentConfig, profile: CapabilityProfile): Enforcement | undefined {
  if (agent.type === "direct") {
    if (agent.mode === "tool-loop") return "tool-policy";
    return profile === "read-only" ? "tool-policy" : undefined;
  }
  return BUNDLED_ADAPTERS[agent.adapter]?.profiles[profile]?.enforcement;
}

/** True when the agent can be given an effort. A bundled CLI passes one through `{effort}`. */
function canPassEffort(agent: AgentConfig): boolean {
  if (agent.type !== "cli") return false;
  const spec = BUNDLED_ADAPTERS[agent.adapter];
  if (spec === undefined) return true;
  return spec.args.some((group) => group.some((arg) => arg.includes("{effort}")));
}

function hasModelSlot(agent: AgentConfig): boolean {
  if (agent.type !== "cli") return false;
  const spec = BUNDLED_ADAPTERS[agent.adapter];
  if (spec === undefined) return false;
  return spec.args.some((group) => group.some((arg) => arg.includes("{model}")));
}

function usesOf(assignment: RoleAssignment): Use[] {
  const first = assignment.pinned === undefined ? [...assignment.runners] : [assignment.pinned];
  const dropped = assignment.model !== undefined;
  return [
    ...first.map((id) => ({ id, effort: assignment.effort, needsOwnModel: false })),
    ...assignment.failover.map((id) => {
      const spec = assignment.failoverSpecs?.[id];
      return {
        id,
        effort: spec?.effort ?? assignment.effort,
        needsOwnModel: spec?.model === undefined && dropped,
      };
    }),
  ];
}

function judge(
  config: HailConfig,
  assignment: RoleAssignment,
  profile: CapabilityProfile,
  path: readonly string[],
): ConfigIssue[] {
  const min = assignment.minEnforcement;
  const seen = new Set<string>();
  const issues: ConfigIssue[] = [];
  const add = (message: string): void => {
    if (seen.has(message)) return;
    seen.add(message);
    issues.push({ path: formatPath(path), message });
  };
  if (
    assignment.pinned !== undefined &&
    (assignment.when ?? []).some((rule) => rule.agents !== undefined)
  ) {
    add(`is pinned to ${assignment.pinned}, so a when rule's agents are not used`);
  }
  for (const use of usesOf(assignment)) {
    const agent = config.agents[use.id];
    if (agent === undefined || !known(agent)) continue;
    const level = offered(agent, profile);
    const role = assignment.role;
    if (level === undefined) {
      add(`${use.id} cannot take ${role}: it does not offer the ${profile} profile`);
    } else if (min !== undefined && !satisfiesEnforcement(level, min)) {
      add(
        `${use.id} cannot take ${role}: it enforces the ${profile} profile at ${level}, below ${min}`,
      );
    }
    if (use.effort !== undefined && !canPassEffort(agent)) {
      add(
        `${use.id} cannot take ${role} at effort ${use.effort}: this agent cannot be given an effort`,
      );
    }
    if (
      use.needsOwnModel &&
      hasModelSlot(agent) &&
      agent.type === "cli" &&
      agent.model === undefined
    ) {
      add(
        `${use.id} cannot take ${role}: this stand-in is given no model, and the agent names none`,
      );
    }
  }
  return issues;
}

function snapshots(assignment: RoleAssignment): RoleAssignment[] {
  const rules = assignment.when ?? [];
  return [assignment, ...rules.map((rule: LabelRule) => assignmentFor(assignment, rule))];
}

/** Warnings for agents that cannot do a configured role. Pure. */
export function agentFitWarnings(config: HailConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const look = (
    role: string,
    profile: CapabilityProfile,
    settings: RoleConfig | undefined,
    path: readonly string[],
  ): void => {
    if (settings === undefined) return;
    const assignment = toRoleAssignment(role, profile, settings);
    for (const snapshot of snapshots(assignment)) {
      issues.push(...judge(config, snapshot, profile, path));
    }
  };
  for (const repo of Object.values(config.repos)) {
    if (repo.mode === "off") continue;
    const at = (name: string): string[] => ["repos", repo.slug, "roles", name];
    look("review", "read-only", repo.roles.review, at("review"));
    look("fix", "workspace-write", repo.roles.fix, at("fix"));
    look("resolve", "workspace-write", repo.roles.resolve, at("resolve"));
    look("plan", "read-only", repo.roles.plan, at("plan"));
    look("build", "workspace-write", repo.roles.build, at("build"));
    for (const id of agentReviewersOf(config, repo)) {
      const reviewer = config.reviewers[id];
      if (reviewer?.type !== "agent") continue;
      const assignment = toRoleAssignment("external", "read-only", reviewer);
      issues.push(...judge(config, assignment, "read-only", ["reviewers", id]));
    }
  }
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = `${issue.path}\0${issue.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

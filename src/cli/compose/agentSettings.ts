import type { FailoverEntry } from "../../config/schema/agents.js";
import { failoverIds, failoverSpecsOf, seatAgentIds } from "../../config/seats.js";
import type { HailConfig, RepoConfig } from "../../config/types.js";
import type { BudgetLimit } from "../../core/types.js";
import { estimateTokensFromChars } from "../../core/usage.js";
import { estimateInUnit } from "../../pipeline/budget.js";
import { estimateOf } from "../../pipeline/budgetLedger.js";
import type { CheckLogSettings, FixSettings } from "../../pipeline/handlers/fixPorts.js";
import type {
  AgentRepoSettings,
  BuildSettings,
  RoleSettings,
} from "../../pipeline/handlers/ports.js";
import type { ResolvePorts } from "../../pipeline/handlers/syncPorts.js";
import type {
  CapabilityProfile,
  Enforcement,
  LabelRule,
  RoleAssignment,
} from "../../runners/types.js";
import type { SecretValueRegistry } from "../../secrets/index.js";
import { parseDuration } from "../../util/duration.js";
import { pathMatcher } from "../../workspace/glob.js";
import { conflictRole } from "./conflictRole.js";
import { ownAccountIds } from "./access.js";
import { bytes } from "./host.js";
import { scanPushFor } from "./scans.js";

/** Output tokens held for a run before it starts, on top of the largest prompt it may get. */
export const ESTIMATED_OUTPUT_TOKENS = 8_000;

/** One `when` rule. Arrays stay readonly so a frozen configuration can be passed. */
interface StaffedRule {
  readonly labels: readonly string[];
  readonly agents?: readonly string[] | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly failover?: readonly FailoverEntry[] | undefined;
}

/** A role or an agent reviewer. `when` belongs to a role; a reviewer has none. */
interface Staffed {
  readonly agents: readonly string[];
  readonly rotate_every_rounds: number;
  readonly pinned?: string | undefined;
  readonly failover: readonly FailoverEntry[];
  readonly min_enforcement?: Enforcement | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly when?: readonly StaffedRule[] | undefined;
}

function toLabelRule(rule: StaffedRule): LabelRule {
  const specs = rule.failover === undefined ? undefined : failoverSpecsOf(rule.failover);
  return {
    labels: rule.labels,
    ...(rule.agents === undefined ? {} : { agents: rule.agents }),
    ...(rule.model === undefined ? {} : { model: rule.model }),
    ...(rule.effort === undefined ? {} : { effort: rule.effort }),
    ...(rule.failover === undefined ? {} : { failover: failoverIds(rule.failover) }),
    ...(specs === undefined || Object.keys(specs).length === 0 ? {} : { failoverSpecs: specs }),
  };
}

/** Every agent a mapped assignment may run, including a rule's own list. */
function assignmentAgentIds(assignment: RoleAssignment): readonly string[] {
  return seatAgentIds({
    agents: assignment.runners,
    pinned: assignment.pinned,
    failover: assignment.failover,
    when: assignment.when,
  });
}

/** Maps one configured role onto a runner assignment. The profile is the role's fixed one. */
export function toRoleAssignment(
  role: string,
  profile: CapabilityProfile,
  settings: Staffed,
): RoleAssignment {
  const specs = failoverSpecsOf(settings.failover);
  const when = (settings.when ?? []).map(toLabelRule);
  return {
    role,
    profile,
    runners: settings.agents,
    rotateEveryRounds: settings.rotate_every_rounds,
    failover: failoverIds(settings.failover),
    ...(settings.pinned === undefined ? {} : { pinned: settings.pinned }),
    ...(settings.min_enforcement === undefined ? {} : { minEnforcement: settings.min_enforcement }),
    ...(settings.model === undefined ? {} : { model: settings.model }),
    ...(settings.effort === undefined ? {} : { effort: settings.effort }),
    ...(Object.keys(specs).length === 0 ? {} : { failoverSpecs: specs }),
    ...(when.length === 0 ? {} : { when }),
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
  instructions: RepoConfig["instructions"],
): RoleSettings {
  const rules = instructions.file === undefined ? 0 : bytes(instructions.max_size);
  const agents = assignmentAgentIds(assignment).flatMap((id) => config.agents[id] ?? []);
  return {
    assignment,
    template,
    maxDataChars,
    timeoutMs: Math.max(...agents.map((agent) => parseDuration(agent.timeout))),
    idleTimeoutMs: Math.max(...agents.map((agent) => parseDuration(agent.idle_timeout))),
    estimate: {
      inputTokens: estimateTokensFromChars(template.length + rules + maxDataChars),
      outputTokens: ESTIMATED_OUTPUT_TOKENS,
      estimated: true,
    },
  };
}

/** One configured role of one repository, as the budgets see it. */
export interface BudgetedRole {
  /** The slug of its repository. */
  readonly repo: string;
  readonly settings: Pick<RoleSettings, "assignment" | "estimate">;
}

/**
 * What the smallest run that counts against `limit` adds to it, in its unit.
 * Null when no configured role counts against it. A run without a price
 * counts as `unpricedCostUsd`, as it does when it is reserved.
 */
export function smallestRunOf(
  roles: readonly BudgetedRole[],
  { scope, scopeId, unit }: BudgetLimit,
  unpricedCostUsd: number | null,
): number | null {
  const counted = roles.filter(({ repo, settings: { assignment } }) => {
    if (scopeId === undefined) return true;
    if (scope === "repo") return repo.toLowerCase() === scopeId.toLowerCase();
    if (scope === "runner") return assignmentAgentIds(assignment).includes(scopeId);
    return true;
  });
  const sizes = counted.map(({ settings }) =>
    estimateInUnit(estimateOf(settings.estimate, {}, unpricedCostUsd), unit),
  );
  return sizes.length === 0 ? null : Math.min(...sizes);
}

/** How much of a failing check's log the fixer gets, and which known credentials are taken out of it. */
export function toCheckLogSettings(
  repo: RepoConfig,
  registry: Pick<SecretValueRegistry, "spans">,
): CheckLogSettings {
  return {
    maxBytes: bytes(repo.checks.failure_log_limit),
    locateSecrets: (text) => registry.spans(text),
  };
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
            repo.instructions,
          ),
    baseChanges: repo.review.base_changes.enabled
      ? {
          maxFiles: repo.review.base_changes.max_files,
          maxLines: repo.review.base_changes.max_lines,
        }
      : null,
    advisoryFindings: "fix",
    fixSeverities: repo.review.blocking_severities,
    distinctFromFixer: repo.review.distinct_from_fixer,
    maxAutoRetries: repo.review.max_unusable_results,
  };
}

/** What the fix settings read at run time. */
export interface FixReads {
  readonly failingChecks: FixSettings["failingChecks"];
  /** The registry the worker's own secrets are in, or their values stay in a check's log. */
  readonly registry: Pick<SecretValueRegistry, "spans">;
}

/**
 * How a conflict with the base branch is settled in one repository
 * (`conflictRole`). Null when the configuration leaves conflicts to a person.
 */
export function toResolverSettings(
  config: HailConfig,
  repo: RepoConfig,
  template: string,
): ReturnType<ResolvePorts["resolverFor"]> {
  const staffed = conflictRole(repo);
  if (staffed === null) return null;
  return {
    role: toRoleSettings(
      config,
      toRoleAssignment("resolve", "workspace-write", staffed),
      template,
      bytes(repo.review.max_diff_size),
      repo.instructions,
    ),
    // The matcher of the push policy, so that both read a pattern the same way.
    isProtected: pathMatcher(repo.fix.protected_paths),
  };
}

/**
 * The fix settings of a repository, or null when it wants no fixer.
 *
 * Invariants:
 * - The secret scan runs with the allow-list of the installation's own
 *   configuration, never with anything from the pull request.
 * - Only a thread the bot's own account opened may be resolved. A person's
 *   thread and an external reviewer's are theirs to close.
 *
 * @throws {Error} when the security section cannot be honoured.
 */
export function toFixSettings(
  config: HailConfig,
  repo: RepoConfig,
  fixerTemplate: string,
  deciderTemplate: string,
  ports: FixReads,
): FixSettings | null {
  const role = repo.roles.fix;
  if (!repo.fix.enabled || role === undefined) return null;
  const own = ownAccountIds(config.forges[repo.forge]);
  return {
    fix: toRoleSettings(
      config,
      toRoleAssignment("fix", "workspace-write", role),
      fixerTemplate,
      bytes(repo.review.max_diff_size),
      repo.instructions,
    ),
    distinctFromReviewer: repo.fix.distinct_from_reviewer,
    scanPush: scanPushFor(repo.security),
    // The configuration has no key for either: a claim that names no test, or a test that also
    // passes without the fix, is unproven and stays open for a person. It is never verified.
    claimPolicy: { requireTest: false, requireFailFirst: false },
    failingChecks: ports.failingChecks,
    checkLog: toCheckLogSettings(repo, ports.registry),
    mergesBase: repo.sync.policy === "merge-base",
    maxQueueRepairs: repo.fix.max_queue_repairs,
    mayResolveThread: ({ author }) => author?.id !== undefined && own.includes(author.id),
    decideFirst: {
      enabled: repo.fix.decide_first,
      models: repo.fix.decide_first_models,
      timeoutMs: repo.fix.decide_first_minutes * 60_000,
      template: deciderTemplate,
    },
  };
}

/**
 * The planner's role in a repository, or null where building is off. Without
 * `roles.plan` the agents of `roles.review` plan, as the settings say. One
 * prompt holds as much of an issue as a review holds of a change.
 */
export function toPlanSettings(
  config: HailConfig,
  repo: RepoConfig,
  plannerTemplate: string,
): RoleSettings | null {
  const role = repo.roles.plan ?? repo.roles.review;
  if (!repo.build.enabled || role === undefined) return null;
  const assignment = toRoleAssignment("plan", "read-only", role);
  const maxDataChars = bytes(repo.review.max_diff_size);
  return toRoleSettings(config, assignment, plannerTemplate, maxDataChars, repo.instructions);
}

/** The `build` section of a repository, with the limits and paths of other sections that bind a plan. */
export function toBuildSettings(repo: RepoConfig): BuildSettings {
  const { build, commands, limits, fix } = repo;
  const { top, priorities, bug } = build.order;
  return {
    ...{ enabled: build.enabled, label: build.label, attempts: build.attempts },
    tags: { approve: commands.approve, answer: commands.answer },
    order: {
      ...(top === undefined ? {} : { topLabel: top }),
      priorityLabels: priorities,
      bugLabel: bug,
    },
    maxOpenPrs: build.max_open_prs,
    unreadWaitMs: parseDuration(build.unread_wait),
    placeNoticeMs: parseDuration(build.place_notice_after),
    protectedPaths: fix.protected_paths,
    concerns: build.ask_first,
    neverDocumentation: build.never_documentation,
    rules: {
      ...{ maxChangedLines: limits.pr.max_changed_lines.max, maxFiles: limits.pr.max_files.max },
      ...{ maxShare: build.max_share, maxParts: build.max_parts },
      ...{ whenTooBig: build.oversized, splitNotice: build.split_notice },
      approval: build.plan_approval,
    },
  };
}

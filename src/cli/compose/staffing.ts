import type { AgentStaffing } from "../../config/check.js";
import { formatPath } from "../../config/errors.js";
import type { ConfigIssue } from "../../config/errors.js";
import { agentReviewersOf, externalFixerRule, reviewStagesOf } from "../../config/reviewStages.js";
import type { HailConfig, RepoConfig, RoleConfig } from "../../config/types.js";
import { assign, preferenceOrder } from "../../runners/assignment.js";
import { assignmentFor } from "../../runners/choice.js";
import { barsFor } from "../../runners/independence.js";
import type {
  Bar,
  CapabilityProfile,
  FailoverOverlay,
  LabelRule,
  RoleAssignment,
} from "../../runners/types.js";
import { agentFitWarnings } from "./agentFit.js";
import { conflictRole } from "./conflictRole.js";
import { toRoleAssignment } from "./agentSettings.js";
import { EXTERNAL_AGENT_ROLE } from "./externalAgents.js";

/** Rounds played to see who gets a turn: several full cycles of any list worth configuring. */
const ROUNDS = 60;

/** Every agent that may ever take the role: its first choices and its failover list. */
function mayTake(role: RoleAssignment): string[] {
  return [...new Set([...preferenceOrder(role, []), ...role.failover])];
}

/**
 * Each way the role can be staffed: as written, and once per `when` rule.
 * The lists are not unioned, so a rule that leaves a single agent still shows.
 */
function ways(role: RoleAssignment): string[][] {
  return [mayTake(role), ...(role.when ?? []).map((rule) => mayTake(assignmentFor(role, rule)))];
}

/** Whether the role changes agents from round to round. */
function rotates(role: RoleAssignment): boolean {
  const several = new Set(role.runners).size > 1;
  return role.pinned === undefined && (role.rotateEveryRounds ?? 0) > 0 && several;
}

/**
 * The assignment for a round in which every agent works. Nothing is known
 * here about what an adapter enforces: that is checked when the worker starts.
 */
function choose(role: RoleAssignment, turns: readonly string[], bars: readonly Bar[]) {
  const all = mayTake(role).map((id) => [id, "sandboxed"] as const);
  // "sandboxed" meets every minimum, so no agent is left out for its enforcement.
  const enforcement = Object.fromEntries(all);
  return assign({ assignment: role, turns, bars, breakers: [], enforcement });
}

/** Who reviews and who fixes, round after round, or null when a round could not be staffed. */
function play(
  repo: RepoConfig,
  review: RoleAssignment,
  fix: RoleAssignment,
): { readonly review: string[]; readonly fix: string[] } | null {
  const seats = { review: [] as string[], fix: [] as string[] };
  while (seats.fix.length < ROUNDS) {
    const wrote = barsFor(
      "review.distinct_from_fixer",
      repo.review.distinct_from_fixer,
      seats.fix.slice(-1),
    );
    const reviewer = choose(review, seats.review, wrote);
    if (reviewer.kind !== "run") return null;
    seats.review.push(reviewer.runnerId);
    const raised = barsFor("fix.distinct_from_reviewer", repo.fix.distinct_from_reviewer, [
      reviewer.runnerId,
    ]);
    const fixer = choose(fix, seats.fix, raised);
    if (fixer.kind !== "run") return null;
    seats.fix.push(fixer.runnerId);
  }
  return seats;
}

function failoverBits(
  ids: readonly string[],
  specs?: Readonly<Record<string, FailoverOverlay>>,
): string {
  return ids
    .map((id) => {
      const spec = specs?.[id];
      const parts = [
        ...(spec?.model === undefined ? [] : [`model ${spec.model}`]),
        ...(spec?.effort === undefined ? [] : [`effort ${spec.effort}`]),
      ];
      return parts.length === 0 ? id : `${id} (${parts.join(", ")})`;
    })
    .join(", ");
}

function whenText(rules: readonly LabelRule[]): string {
  const bits = rules.map((rule) => {
    const parts = [
      ...(rule.agents === undefined ? [] : [rule.agents.join(", ")]),
      ...(rule.model === undefined ? [] : [`model ${rule.model}`]),
      ...(rule.effort === undefined ? [] : [`effort ${rule.effort}`]),
      ...(rule.failover === undefined || rule.failover.length === 0
        ? []
        : [`failover ${failoverBits(rule.failover, rule.failoverSpecs)}`]),
    ];
    const detail = parts.length === 0 ? "" : `: ${parts.join(", ")}`;
    return `${rule.labels.join(", ")}${detail}`;
  });
  return `; when ${bits.join("; ")}`;
}

/** One line: who takes the role, in which order, and what keeps them apart. */
function describeRole(
  role: RoleAssignment,
  settings: Pick<RoleConfig, "rotate_every_rounds">,
  rule?: string,
  name = "",
): string {
  const every = settings.rotate_every_rounds;
  const how =
    role.pinned !== undefined
      ? `${role.pinned} (pinned)`
      : rotates(role)
        ? `${role.runners.join(", ")} (rotates every ${every === 1 ? "round" : `${String(every)} rounds`})`
        : `${role.runners.join(", ")}${role.runners.length > 1 ? " (in order of preference, no rotation)" : ""}`;
  const tuned = [
    ...(role.model === undefined ? [] : [`model ${role.model}`]),
    ...(role.effort === undefined ? [] : [`effort ${role.effort}`]),
  ];
  const choice = tuned.length === 0 ? "" : `; ${tuned.join("; ")}`;
  const failover =
    role.failover.length === 0
      ? ""
      : `; failover ${failoverBits(role.failover, role.failoverSpecs)}`;
  const when = role.when === undefined || role.when.length === 0 ? "" : whenText(role.when);
  return `${role.role}${name}: ${how}${choice}${failover}${when}${rule === undefined ? "" : `; ${rule}`}`;
}

/**
 * `plan` and `build` are printed and not run. Omitted, each repeats the role
 * it borrows. A role that is set uses its own assignment.
 */
function quietRole(
  name: "plan" | "build",
  from: "review" | "fix",
  profile: CapabilityProfile,
  own: RoleConfig | undefined,
  source: RoleConfig | undefined,
): string | undefined {
  if (own !== undefined) {
    const line = describeRole(toRoleAssignment(name, profile, own), own);
    return `${line}; nothing runs this role yet`;
  }
  if (source === undefined) return undefined;
  const line = describeRole(toRoleAssignment(name, profile, source), source);
  return `${line}; the agents of ${from}; nothing runs this role yet`;
}

/**
 * Who works on each repository, for `hail config check`.
 *
 * Invariant: it asks the same `assign` and `barsFor` the worker uses, so it
 * cannot promise a rotation or an independence the worker would not give.
 *
 * A `require` that can leave a round with nobody is a warning; a `prefer`
 * that can only ever be waived, and a rotation in which somebody never gets
 * a turn, are notes.
 */
export function staffingOf(config: HailConfig): AgentStaffing {
  const agents: Record<string, readonly string[]> = {};
  const warnings: ConfigIssue[] = [];
  const notes: ConfigIssue[] = [];
  for (const repo of Object.values(config.repos)) {
    if (repo.mode === "off") continue;
    const { roles } = repo;
    const reviews = reviewStagesOf(repo).internal !== "off" && roles.review !== undefined;
    const fixes = repo.fix.enabled && roles.fix !== undefined;
    const review = roles.review && toRoleAssignment("review", "read-only", roles.review);
    const fix = roles.fix && toRoleAssignment("fix", "workspace-write", roles.fix);
    const lines: string[] = [];
    const apart = reviews && fixes;
    const own = repo.review.distinct_from_fixer;
    const answers = repo.fix.distinct_from_reviewer;
    if (reviews && review && roles.review) {
      const rule = apart ? `not the agent that wrote the change: ${own}` : undefined;
      lines.push(describeRole(review, roles.review, rule));
    }
    if (fixes && fix && roles.fix) {
      const rule = apart ? `not the agent that raised the findings: ${answers}` : undefined;
      lines.push(describeRole(fix, roles.fix, rule));
    }
    const settles = conflictRole(repo);
    if (settles === null) {
      lines.push("resolve: nobody; a conflict with the base branch goes to a person");
    } else {
      // This role never rotates, whatever the role it borrows its agents from does.
      const seat = { ...settles, rotate_every_rounds: 0 };
      const rule = settles === roles.resolve ? undefined : "the agents of fix";
      lines.push(describeRole(toRoleAssignment("resolve", "workspace-write", seat), seat, rule));
    }
    for (const id of agentReviewersOf(config, repo)) {
      const reviewer = config.reviewers[id];
      if (reviewer?.type !== "agent") continue;
      const seat = toRoleAssignment(EXTERNAL_AGENT_ROLE, "read-only", reviewer);
      const wrote = externalFixerRule(reviewStagesOf(repo).external, reviewer.distinct_from_fixer);
      const rule =
        `not the agent that wrote the change: ${wrote}; ` +
        `not the agent that did the internal review: ${reviewer.distinct_from_reviewer}`;
      lines.push(describeRole(seat, reviewer, rule, ` (${id})`));
    }
    const plan = quietRole("plan", "review", "read-only", roles.plan, roles.review);
    const build = quietRole("build", "fix", "workspace-write", roles.build, roles.fix);
    if (plan !== undefined) lines.push(plan);
    if (build !== undefined) lines.push(build);
    agents[repo.slug] = lines;
    if (!apart || review === undefined || fix === undefined) continue;

    const at = (section: "review" | "fix", key: string): string =>
      formatPath(["repos", repo.slug, section, key]);
    const reviewWays = ways(review);
    const fixWays = ways(fix);
    const named = (ids: ReadonlySet<string>): string => [...ids].join(", ");
    // An agent that may never answer its own findings only fixes what another one raised.
    // Each rule is its own staffing: a rule that leaves one agent is not hidden by the role's list.
    const selfReview = new Set<string>();
    for (const fixers of fixWays) {
      for (const reviewers of reviewWays) {
        const canFix = fixers.filter(
          (id) => answers !== "require" || reviewers.some((other) => other !== id),
        );
        for (const id of canFix) {
          if (reviewers.length > 0 && reviewers.every((other) => other === id)) selfReview.add(id);
        }
      }
    }
    if (selfReview.size > 0 && own !== "off") {
      const path = at("review", "distinct_from_fixer");
      const who = named(selfReview);
      if (own === "require") {
        warnings.push({
          path,
          message:
            `is require, and ${who} is the only agent that may review what it fixed: ` +
            "every review after such a fix stops with a notice. Add a second agent to roles.review " +
            "(agents or failover), or set this to prefer to accept a review by the change's own author when there is no other",
        });
      } else {
        notes.push({
          path,
          message:
            `is prefer, and ${who} may review what it fixed when no other agent can run. ` +
            "For a label rule that names only the author, Hail first tries the role's own agents and failover.",
        });
      }
    }
    const selfFix = new Set<string>();
    for (const reviewers of reviewWays) {
      for (const fixers of fixWays) {
        for (const id of reviewers) {
          if (fixers.length > 0 && fixers.every((other) => other === id)) selfFix.add(id);
        }
      }
    }
    if (selfFix.size > 0 && answers !== "off") {
      const who = named(selfFix);
      const path = at("fix", "distinct_from_reviewer");
      if (answers === "require") {
        warnings.push({
          path,
          message:
            `is require, and ${who} is the only agent that may answer the findings it raised: ` +
            "every such fix stops with a notice. Add a second agent to roles.fix (agents or failover), " +
            "or set this to prefer to accept the same agent when there is no other",
        });
      } else {
        notes.push({
          path,
          message: `is prefer, and there is no other agent: ${who} answers the findings it raised itself`,
        });
      }
    }
    const seats = play(repo, review, fix);
    if (seats === null) continue;
    for (const [role, name] of [
      [review, "review"],
      [fix, "fix"],
    ] as const) {
      if (!rotates(role)) continue;
      const took = new Set(seats[name].slice(-ROUNDS / 2));
      const never = [...new Set(role.runners)].filter((id) => !took.has(id));
      if (never.length === 0) continue;
      notes.push({
        path: formatPath(["repos", repo.slug, "roles", name, "rotate_every_rounds"]),
        message:
          `never reaches ${never.join(", ")} while every agent works, because the reviewer and the fixer ` +
          "must differ. Rotation in both roles needs three agents in each",
      });
    }
  }
  warnings.push(...agentFitWarnings(config));
  return { agents, warnings, notes };
}

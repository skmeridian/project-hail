import { formatPath, type ConfigIssue } from "../errors.js";
import { externalFixerRule, reviewStagesOf } from "../reviewStages.js";
import type { FailoverEntry } from "../schema/agents.js";
import { failoverIds } from "../seats.js";
import type { HailConfig, RepoConfig } from "../types.js";

/** An agent as a seat runs it: the seat's model replaces the agent's own, except for a stand-in. */
interface Seated {
  readonly id: string;
  /** What runs it: two agents with the same text are the same tool. */
  readonly tool: string;
  readonly model: string | undefined;
}

/** One `when` rule as the same-tool check reads it. A model left out is absent, not inherited. */
interface RuleView {
  readonly agents?: readonly string[] | undefined;
  readonly model?: string | undefined;
  readonly failover?: readonly FailoverEntry[] | undefined;
}

interface Seat {
  readonly agents: readonly string[];
  readonly failover: readonly FailoverEntry[];
  readonly pinned?: string | undefined;
  readonly model?: string | undefined;
  readonly when?: readonly RuleView[] | undefined;
}

/**
 * One way the seat is staffed. A rule that names agents uses their own model
 * when it names none, and it has no pin. A rule that names no agents keeps
 * the seat's model and pin.
 */
function viewOf(seat: Seat, rule?: RuleView): Seat {
  if (rule === undefined) return { ...seat, when: undefined };
  const named = rule.agents;
  const namesAgents = named !== undefined;
  const model = rule.model !== undefined ? rule.model : namesAgents ? undefined : seat.model;
  return {
    agents: namesAgents ? named : seat.agents,
    ...(namesAgents || seat.pinned === undefined ? {} : { pinned: seat.pinned }),
    failover: rule.failover ?? seat.failover,
    ...(model === undefined ? {} : { model }),
  };
}

function seatedOnce(config: HailConfig, seat: Seat): Seated[] {
  const first = seat.pinned === undefined ? [...seat.agents] : [seat.pinned];
  const own = first.length;
  return [...first, ...failoverIds(seat.failover)].flatMap((id, index) => {
    const agent = config.agents[id];
    if (agent === undefined) return [];
    const tool =
      agent.type === "cli" ? ["cli", agent.adapter] : ["direct", agent.api, agent.base_url ?? ""];
    const standIn = index < own ? undefined : seat.failover[index - own];
    const overlay =
      index < own ? seat.model : typeof standIn === "object" ? standIn.model : undefined;
    return [{ id, tool: tool.join(" "), model: overlay ?? agent.model }];
  });
}

/** The seat as written, and once for each rule, with that rule's own model. */
function seatedIn(config: HailConfig, seat: Seat): Seated[] {
  const views = [viewOf(seat), ...(seat.when ?? []).map((rule) => viewOf(seat, rule))];
  return views.flatMap((view) => seatedOnce(config, view));
}

/** Two names for one tool. Where one of them names no model, it can be the other's. */
function sameTool(a: Seated, b: Seated): boolean {
  const models = a.model === undefined || b.model === undefined || a.model === b.model;
  return a.id !== b.id && a.tool === b.tool && models;
}

interface Rule {
  readonly path: string;
  readonly subject: string;
  readonly strength: string;
  /** Who did the earlier work, and who may take the seat that has to differ. */
  readonly earlier: readonly Seated[];
  readonly later: readonly Seated[];
}

function rulesOf(config: HailConfig, repo: RepoConfig): Rule[] {
  const stages = reviewStagesOf(repo);
  const { roles } = repo;
  const seat = (on: boolean, role: Seat | undefined): Seated[] =>
    on && role !== undefined ? seatedIn(config, role) : [];
  const fixers = seat(repo.fix.enabled, roles.fix);
  const reviewers = seat(stages.internal !== "off", roles.review);
  const at = (...keys: string[]): string => formatPath(["repos", repo.slug, ...keys]);
  const rules: Rule[] = [
    {
      ...{ path: at("review", "distinct_from_fixer"), subject: "" },
      ...{ strength: repo.review.distinct_from_fixer, earlier: fixers, later: reviewers },
    },
    {
      ...{ path: at("fix", "distinct_from_reviewer"), subject: "" },
      ...{ strength: repo.fix.distinct_from_reviewer, earlier: reviewers, later: fixers },
    },
  ];
  for (const id of stages.external === "off" ? [] : repo.external_review.reviewers) {
    const reviewer = config.reviewers[id];
    if (reviewer?.type !== "agent") continue;
    const later = seatedIn(config, reviewer);
    const path = at("external_review", "reviewers");
    rules.push(
      {
        ...{ path, subject: `${id}: distinct_from_fixer `, earlier: fixers, later },
        strength: externalFixerRule(stages.external, reviewer.distinct_from_fixer),
      },
      {
        ...{ path, subject: `${id}: distinct_from_reviewer `, earlier: reviewers, later },
        strength: reviewer.distinct_from_reviewer,
      },
    );
  }
  return rules.filter(({ strength }) => strength !== "off");
}

/**
 * Where a rule that wants another agent can be met by the same tool under
 * another name. The rules compare agent ids, so two ids with one adapter
 * count as two agents, although it is the same program that judges its own
 * work. One finding per rule and repository. It names the agents and repeats
 * no other setting.
 */
export function sameToolWarnings(config: HailConfig): ConfigIssue[] {
  const warnings: ConfigIssue[] = [];
  for (const repo of Object.values(config.repos)) {
    if (repo.mode === "off") continue;
    for (const { path, subject, strength, earlier, later } of rulesOf(config, repo)) {
      const pairs = new Set(
        earlier.flatMap((a) =>
          later.filter((b) => sameTool(a, b)).map((b) => [a.id, b.id].sort().join(" and ")),
        ),
      );
      if (pairs.size === 0) continue;
      warnings.push({
        path,
        message:
          `${subject}is ${strength}, but ${[...pairs].join(", ")} are the same tool under two names: ` +
          "Hail compares names, so one may follow the other. Use a different adapter or model for one of them",
      });
    }
  }
  return warnings;
}

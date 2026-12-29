/**
 * Which agent, model and effort a job uses. One pure function of the role,
 * the trusted labels, the earlier turns and the open pauses. It calls
 * `assign`, so rotation and independence stay as they are, then applies a
 * failover object's model and effort. A plain failover id still drops the
 * role's model and keeps its effort.
 */
import type { BreakerStore } from "../core/types.js";
import { assign, assignmentLogEvent } from "./assignment.js";
import { pauseFor, readBreakers } from "./breakers.js";
import type { ThreadSubject } from "./breakers.js";
import type {
  AssignmentDecision,
  AssignmentInput,
  Breaker,
  LabelRule,
  RoleAssignment,
} from "./types.js";

/** Labels that may choose a rule, or null when they could not be read. */
export interface ChoiceInput extends AssignmentInput {
  readonly labels: readonly string[] | null;
}

/** The agent, model and effort for one run, and why, in plain words. */
export interface RoleChoice {
  /** The assignment used for this choice, after labels and independence. */
  readonly assignment: RoleAssignment;
  readonly agent?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly reason: string;
  readonly decision: AssignmentDecision;
}

const sameLabel = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** Labels named by the role's rules. Empty when no rule can change the choice. */
export function wantedLabels(assignment: RoleAssignment): readonly string[] {
  return [...new Set((assignment.when ?? []).flatMap((rule) => [...rule.labels]))];
}

function matchingRule(
  rules: readonly LabelRule[] | undefined,
  labels: readonly string[] | null,
): LabelRule | undefined {
  if (labels === null || rules === undefined) return undefined;
  return rules.find((rule) =>
    rule.labels.some((want) => labels.some((have) => sameLabel(want, have))),
  );
}

/** Assignment selected by one already-resolved set of trusted labels. */
export function assignmentForLabels(
  base: RoleAssignment,
  labels: readonly string[] | null,
): RoleAssignment {
  return assignmentFor(base, matchingRule(base.when, labels));
}

/**
 * The assignment `assign` sees after one rule.
 *
 * A rule that names agents does not keep the role's model: a model id belongs
 * to one agent, so those agents use their own. It also has no pin. It keeps
 * the role's effort, and the role's failover when it names none. A rule that
 * names no agents keeps the role's model and pin unless it sets its own.
 */
export function assignmentFor(base: RoleAssignment, rule?: LabelRule): RoleAssignment {
  if (rule === undefined) return base;
  const named = rule.agents;
  const namesAgents = named !== undefined;
  const { model, pinned, ...rest } = base;
  return {
    ...rest,
    ...(namesAgents ? { runners: [...named] } : pinned === undefined ? {} : { pinned }),
    ...(rule.model !== undefined
      ? { model: rule.model }
      : namesAgents || model === undefined
        ? {}
        : { model }),
    ...(rule.effort === undefined ? {} : { effort: rule.effort }),
    ...(rule.failover === undefined
      ? {}
      : { failover: [...rule.failover], failoverSpecs: rule.failoverSpecs ?? {} }),
  };
}

function withStandIn(assignment: RoleAssignment, decision: AssignmentDecision): AssignmentDecision {
  if (decision.kind !== "run" || decision.source !== "failover") return decision;
  const spec = assignment.failoverSpecs?.[decision.runnerId];
  if (spec === undefined) return decision;
  return {
    ...decision,
    ...(spec.model === undefined ? {} : { model: spec.model }),
    ...(spec.effort === undefined ? {} : { effort: spec.effort }),
  };
}

function stoodInBecause(from: string, input: ChoiceInput): string {
  if (pauseFor(input.breakers, from) !== undefined) return `${from} is paused`;
  if ((input.busy ?? []).includes(from)) return `the sign-in of ${from} is in use`;
  return `${from} could not take this round`;
}

function hitLabel(rule: LabelRule, labels: readonly string[]): string {
  return (
    rule.labels.find((want) => labels.some((have) => sameLabel(want, have))) ?? rule.labels[0] ?? ""
  );
}

function why(
  assignment: RoleAssignment,
  rule: LabelRule | undefined,
  labelsUnknown: boolean,
  decision: Extract<AssignmentDecision, { kind: "run" }>,
  input: ChoiceInput,
): string {
  const stood =
    decision.failoverFrom === undefined ? undefined : stoodInBecause(decision.failoverFrom, input);
  if (labelsUnknown) {
    const base = "because who set the labels could not be read, so the role's own list is used";
    return stood === undefined ? base : `${base}, and ${stood}`;
  }
  if (rule !== undefined && input.labels !== null) {
    const base = `because the pull request has the label ${hitLabel(rule, input.labels)}`;
    if (stood !== undefined) return `${base} and ${stood}`;
    if (assignment.pinned !== undefined) {
      return `${base}, and the role is pinned to that agent`;
    }
    if ((assignment.rotateEveryRounds ?? 0) > 0) return `${base}, and it is that agent's turn`;
    return base;
  }
  if (stood !== undefined) return `because ${stood}`;
  if (assignment.pinned !== undefined) return "because the role is pinned to that agent";
  if ((assignment.rotateEveryRounds ?? 0) > 0) return "because it is that agent's turn";
  return "because that agent is first";
}

function explain(
  assignment: RoleAssignment,
  rule: LabelRule | undefined,
  labelsUnknown: boolean,
  decision: Extract<AssignmentDecision, { kind: "run" }>,
  input: ChoiceInput,
): string {
  const model = decision.model === undefined ? "its own model" : `model ${decision.model}`;
  const effort = decision.effort === undefined ? "" : ` and effort ${decision.effort}`;
  return `${decision.runnerId} takes ${assignment.role} with ${model}${effort}, ${why(
    assignment,
    rule,
    labelsUnknown,
    decision,
    input,
  )}`;
}

/** Role, labels, rotation and pauses to one agent, model, effort and reason. */
export function chooseRole(input: ChoiceInput): RoleChoice {
  const rules = input.assignment.when;
  const labelsUnknown = input.labels === null && (rules?.length ?? 0) > 0;
  const rule = matchingRule(rules, input.labels);
  const effective = assignmentFor(input.assignment, rule);
  let decision = withStandIn(effective, assign({ ...input, assignment: effective }));
  let setAsideRule = false;
  const landed = decision.kind === "run" ? decision.runnerId : undefined;
  // The rule's agents all wrote the change, or the only one of them that can run now did.
  const preferredBars = (input.bars ?? []).filter(
    (bar) =>
      bar.strength === "prefer" &&
      bar.did === "wrote the change under review" &&
      rule?.agents !== undefined &&
      rule.agents.length > 0 &&
      ((landed !== undefined && bar.agents.includes(landed)) ||
        rule.agents.every((agent) => bar.agents.includes(agent))),
  );
  const wrote = (runner: string): boolean =>
    preferredBars.some((bar) => bar.agents.includes(runner));
  // A backup that the rule itself names, and that did not write the change, is what the rule asks for.
  const ruleHasOther =
    rule?.failover !== undefined && decision.kind === "run" && !wrote(decision.runnerId);
  if (preferredBars.length > 0 && !ruleHasOther) {
    const ownDecision = withStandIn(
      input.assignment,
      assign({
        ...input,
        bars: (input.bars ?? []).map((bar) =>
          preferredBars.includes(bar) ? { ...bar, strength: "require" as const } : bar,
        ),
      }),
    );
    if (ownDecision.kind === "run" && !wrote(ownDecision.runnerId)) {
      decision = ownDecision;
      setAsideRule = true;
    }
  }
  if (decision.kind !== "run") return { assignment: effective, reason: decision.reason, decision };
  if (setAsideRule) {
    const model = decision.model === undefined ? "its own model" : `model ${decision.model}`;
    const effort = decision.effort === undefined ? "" : ` and effort ${decision.effort}`;
    return {
      agent: decision.runnerId,
      assignment: input.assignment,
      ...(decision.model === undefined ? {} : { model: decision.model }),
      ...(decision.effort === undefined ? {} : { effort: decision.effort }),
      reason: `${decision.runnerId} takes ${input.assignment.role} with ${model}${effort}, because the label rule was set aside: it left only an agent that wrote the change`,
      decision,
    };
  }
  return {
    agent: decision.runnerId,
    assignment: effective,
    ...(decision.model === undefined ? {} : { model: decision.model }),
    ...(decision.effort === undefined ? {} : { effort: decision.effort }),
    reason: explain(effective, rule, labelsUnknown, decision, input),
    decision,
  };
}

/**
 * Reads the breakers fresh and chooses. Fails closed the same way as
 * `assignFromStore`: when the breakers cannot be read the answer is `paused`.
 */
export async function chooseFromStore(
  store: BreakerStore,
  subject: ThreadSubject,
  now: Date,
  input: Omit<ChoiceInput, "breakers">,
): Promise<RoleChoice> {
  let breakers: Breaker[];
  try {
    breakers = await readBreakers(store, subject, now);
  } catch {
    const decision: AssignmentDecision = {
      kind: "paused",
      reason: "The breaker state could not be read, so agent work is treated as paused.",
    };
    return { assignment: input.assignment, reason: decision.reason, decision };
  }
  return chooseRole({ ...input, breakers });
}

/**
 * The log event for a choice. The first choice is `assignment.chosen`. A
 * stand-in, a pause and a halt keep their event names and gain `reason`: the
 * plain words from `chooseRole`, with label spelling from the operator's file.
 */
export function loggedChoice(
  role: string,
  choice: RoleChoice,
): { readonly event: string; readonly fields: Readonly<Record<string, string>> } {
  const logged = assignmentLogEvent(role, choice.decision);
  if (logged === null) {
    const runner = choice.decision.kind === "run" ? choice.decision.runnerId : "";
    return { event: "assignment.chosen", fields: { role, runner, reason: choice.reason } };
  }
  return { event: logged.event, fields: { ...logged.fields, reason: choice.reason } };
}

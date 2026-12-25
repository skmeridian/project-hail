import type { ChangedFile } from "../forge/types.js";
import type {
  AiDecision,
  Blocker,
  GatePredicate,
  Notice,
  PrSnapshot,
  Readable,
} from "../pipeline/types.js";
import { callRule, qualifiedId } from "./guard.js";
import { APPROVER_ROLE, approvalState, humanApprovalsAtHead } from "./rules/text.js";
import type { BotAccounts } from "./rules/types.js";
import type {
  LoadedPolicy,
  PolicyFault,
  ReviewLimits,
  RiskyChangeRule,
  RuleInput,
  SkipStage,
} from "./types.js";

/** A rule evaluation's answer plus the faults met on the way. Faults must be turned into a blocker with `faultBlocker`. */
export interface Evaluated<T> {
  readonly value: T;
  readonly faults: readonly PolicyFault[];
}

/** The review limits in force, and the rules that tightened them. */
export interface EffectiveReviewLimits {
  readonly maxRounds: number;
  /** Qualified ids of the rules that lowered a limit, for logs. */
  readonly tightenedBy: readonly string[];
}

function isLimits(value: unknown): value is ReviewLimits | null {
  if (value === null) return true;
  if (typeof value !== "object") return false;
  const rounds = (value as { maxRounds?: unknown }).maxRounds;
  return rounds === undefined || (Number.isSafeInteger(rounds) && (rounds as number) >= 1);
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === "boolean";
}

/**
 * Applies the plugins' review rules to the configured limit. A rule can only
 * lower the limit: the result is never above `configuredMaxRounds`, whatever
 * a rule returns. With an unreadable file list no rule runs and the
 * configured limit stands.
 */
export function reviewLimits(
  policies: readonly LoadedPolicy[],
  configuredMaxRounds: number,
  snapshot: PrSnapshot,
  files: Readable<readonly ChangedFile[]>,
): Evaluated<EffectiveReviewLimits> {
  let maxRounds = configuredMaxRounds;
  const tightenedBy: string[] = [];
  const faults: PolicyFault[] = [];
  if (!files.ok) return { value: { maxRounds, tightenedBy }, faults };
  const input: RuleInput = { snapshot, files: files.value };
  for (const policy of policies) {
    for (const rule of policy.definition.reviewRules ?? []) {
      const id = qualifiedId(policy.name, rule.id);
      const result = callRule(id, (copy: RuleInput) => rule.apply(copy), input, isLimits);
      if (!result.ok) {
        faults.push(result.fault);
      } else if (result.value?.maxRounds !== undefined && result.value.maxRounds < maxRounds) {
        maxRounds = result.value.maxRounds;
        tightenedBy.push(id);
      }
    }
  }
  return { value: { maxRounds, tightenedBy }, faults };
}

/**
 * Asks the plugins' skip rules whether a model call is unnecessary. The
 * first rule that says so decides, and its id is the logged reason. Anything
 * uncertain runs the model: an unreadable file list, a faulty rule. A skip
 * records no verdict, so it cannot make the gate pass.
 */
export function skipDecision(
  policies: readonly LoadedPolicy[],
  stage: SkipStage,
  snapshot: PrSnapshot,
  files: Readable<readonly ChangedFile[]>,
): Evaluated<AiDecision> {
  const faults: PolicyFault[] = [];
  if (!files.ok) return { value: { run: true }, faults };
  const input: RuleInput = { snapshot, files: files.value };
  for (const policy of policies) {
    for (const rule of policy.definition.skipRules ?? []) {
      if (rule.stage !== stage) continue;
      const id = qualifiedId(policy.name, rule.id);
      const result = callRule(id, (copy: RuleInput) => rule.skip(copy), input, isBoolean);
      if (!result.ok) faults.push(result.fault);
      else if (result.value && faults.length === 0) {
        return { value: { run: false, reason: `policy:${id}` }, faults };
      }
    }
  }
  return { value: { run: true }, faults };
}

/** A risky-change rule that applies to the pull request. */
export interface RiskyChangeHit {
  /** Qualified rule id. */
  readonly rule: string;
  readonly description: string;
  readonly requires: RiskyChangeRule["requires"];
  /** True when the rule could not be evaluated and is counted as matching. */
  readonly assumed: boolean;
}

/**
 * Lists the risky-change rules that apply. Fails closed: when the file list
 * is unreadable, or a rule is faulty, the rule counts as matching, so a
 * change is never waved through because it could not be inspected.
 */
export function riskyChanges(
  policies: readonly LoadedPolicy[],
  snapshot: PrSnapshot,
  files: Readable<readonly ChangedFile[]>,
): Evaluated<RiskyChangeHit[]> {
  const hits: RiskyChangeHit[] = [];
  const faults: PolicyFault[] = [];
  for (const policy of policies) {
    for (const rule of policy.definition.riskyChangeRules ?? []) {
      const id = qualifiedId(policy.name, rule.id);
      const hit = { rule: id, description: rule.description, requires: rule.requires };
      if (!files.ok) {
        hits.push({ ...hit, assumed: true });
        continue;
      }
      const input: RuleInput = { snapshot, files: files.value };
      const result = callRule(id, (copy: RuleInput) => rule.matches(copy), input, isBoolean);
      if (!result.ok) {
        faults.push(result.fault);
        hits.push({ ...hit, assumed: true });
      } else if (result.value) {
        hits.push({ ...hit, assumed: false });
      }
    }
  }
  return { value: hits, faults };
}

/** The id of the predicate built by `riskyChangePredicate`. */
export const RISKY_CHANGE_PREDICATE_ID = "risky-change-approved";

/**
 * A gate predicate for the risky changes found in a pull request: it passes
 * only when a person who may approve a merge approved the current head. Whose
 * approval counts is decided by {@link humanApprovalsAtHead}, as for the
 * catalogue's rules. An unreadable approval state refuses; a role that could
 * not be read waits, and the gate looks again.
 * `bots` are Hail's own accounts and other bots, whose approvals never count.
 * Re-checked at the merge point, because a push after the approval voids it.
 */
export function riskyChangePredicate(
  hits: readonly RiskyChangeHit[],
  bots: BotAccounts,
): GatePredicate {
  const rules = hits.filter((hit) => hit.requires === "human-approval").map((hit) => hit.rule);
  const block = (reason: string, message: string, stop: "refuse" | "wait"): Blocker => ({
    ...{ predicate: RISKY_CHANGE_PREDICATE_ID, reason, stop },
    message: `${message} (required by ${rules.join(", ")}).`,
  });
  return {
    id: RISKY_CHANGE_PREDICATE_ID,
    inputs: rules.length === 0 ? [] : ["pr", "approval", "approverRoles"],
    onUnreadable: "refuse",
    onFail: "refuse",
    recheckAtMerge: true,
    check(snapshot: PrSnapshot): "pass" | Blocker {
      if (rules.length === 0) return "pass";
      const { pr, approval, approverRoles } = snapshot;
      const have =
        pr.ok && approval.ok && approverRoles.ok
          ? humanApprovalsAtHead(pr.value, approval.value, approverRoles.value, bots)
          : { count: 0, unread: 0 };
      switch (approvalState(have, 1)) {
        case "met":
          return "pass";
        case "unread":
          return block(
            "risky-change-approver-unread",
            `Could not read ${APPROVER_ROLE}, which this change needs`,
            "wait",
          );
        case "missing":
          return block(
            "risky-change-unapproved",
            "This change needs an approval of the current head commit by a person who may approve merges",
            "refuse",
          );
      }
    },
  };
}

/**
 * Applies the plugins' notice templates for the notice's reason. A template
 * can reword the explanation and add actions; the built-in actions always
 * stay, so a notice for a stop can never lose its "what a human can do".
 * The first plugin with a `why` wins; actions from every plugin are added.
 */
export function applyNoticeTemplates(notice: Notice, policies: readonly LoadedPolicy[]): Notice {
  let why = notice.why;
  let whySet = false;
  const actions = [...notice.actions];
  for (const policy of policies) {
    const templates = policy.definition.noticeTemplates ?? {};
    if (!Object.hasOwn(templates, notice.reason)) continue;
    const template = templates[notice.reason];
    if (template === undefined) continue;
    if (template.why !== undefined && !whySet) {
      why = template.why;
      whySet = true;
    }
    for (const action of template.actions ?? []) {
      if (!actions.includes(action)) actions.push(action);
    }
  }
  return { ...notice, why, actions };
}

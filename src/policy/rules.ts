import type { BotAccounts, ChangedFile } from "../forge/types.js";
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
  /** Changed files that made it match. Untrusted: they go into {@link Blocker.asks}, never into a message. */
  readonly paths?: readonly string[];
  /**
   * Set while the answer is still on its way: what the gate then waits for.
   * An approval of the commit makes the answer unnecessary.
   */
  readonly awaits?: Pick<Blocker, "reason" | "message" | "retryAt">;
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
 * not be read waits, and the gate looks again. A missing approval is a quiet
 * wait for people, and names what they are asked about ({@link Blocker.asks}).
 * `bots` names Hail's own accounts and the other listed bots, for bots the forge
 * does not flag.
 * Re-checked at the merge point, because a push after the approval voids it.
 * With `head`, the commit the hits were found at, the hits say nothing about
 * another commit, and the gate reads again.
 */
export function riskyChangePredicate(
  hits: readonly RiskyChangeHit[],
  bots: BotAccounts,
  head?: string,
): GatePredicate {
  const asking = hits.filter((hit) => hit.requires === "human-approval");
  const names = (of: readonly RiskyChangeHit[]) => of.map(({ rule }) => rule).join(", ");
  const block = (reason: string, message: string, stop: "park" | "wait"): Blocker => ({
    ...{ predicate: RISKY_CHANGE_PREDICATE_ID, reason, stop },
    message: `${message} (required by ${names(asking)}).`,
  });
  const unapproved = (): Blocker => {
    const settled = asking.filter(({ awaits }) => awaits === undefined);
    const [open] = asking.flatMap(({ awaits }) => awaits ?? []);
    if (settled.length === 0 && open !== undefined) {
      return { predicate: RISKY_CHANGE_PREDICATE_ID, stop: "wait", ...open };
    }
    const unknown = settled.filter(({ assumed }) => assumed);
    const blocker = block(
      "risky-change-unapproved",
      "This change needs an approval of the current head commit by a person who may approve merges",
      "park",
    );
    const doubt =
      unknown.length === 0
        ? ""
        : ` Hail could not tell whether the change touches what ${names(unknown)} watches, so it counts as if it did.`;
    return {
      ...blocker,
      message: `${blocker.message}${doubt}`,
      asks: settled.map(({ rule, paths }) => ({
        ...{ id: `risky-change:${rule}`, rule },
        ...(paths === undefined || paths.length === 0 ? {} : { paths }),
      })),
    };
  };
  return {
    id: RISKY_CHANGE_PREDICATE_ID,
    inputs: asking.length === 0 ? [] : ["pr", "approval", "approverRoles"],
    onUnreadable: "refuse",
    onFail: "park",
    recheckAtMerge: true,
    check(snapshot: PrSnapshot): "pass" | Blocker {
      const { pr, approval, approverRoles } = snapshot;
      if (head !== undefined && pr.ok && pr.value.headSha !== head) {
        return {
          ...{ predicate: RISKY_CHANGE_PREDICATE_ID, reason: "risky-change-stale", stop: "retry" },
          message: "What makes this change risky was looked up for another commit.",
        };
      }
      if (asking.length === 0) return "pass";
      const have =
        pr.ok && approval.ok && approverRoles.ok
          ? humanApprovalsAtHead(pr.value, approval.value, approverRoles.value, bots)
          : { count: 0, unread: 0 };
      switch (approvalState(have, 1)) {
        case "met":
          return "pass";
        case "unread":
          return {
            ...block(
              "risky-change-approver-unread",
              `Could not read ${APPROVER_ROLE}, which this change needs`,
              "wait",
            ),
            ...(approverRoles.ok && approverRoles.value.some(({ mayPass }) => mayPass === true)
              ? {}
              : { holdsNobody: true }),
          };
        case "missing":
          return unapproved();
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

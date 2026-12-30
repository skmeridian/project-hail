import type { BotAccounts, ChangedFile } from "../../forge/types.js";
import type {
  AdvisoryPredicate,
  Blocker,
  InvariantPredicate,
  PrSnapshot,
  Readable,
  SnapshotField,
} from "../../pipeline/types.js";
import type { LoadedPolicy, NoticeTemplate } from "../types.js";
import { evaluateRule, RULE_CATALOGUE } from "./catalogue.js";
import type { RuleFactValues } from "./catalogue.js";
import { isRuleId, RULE_IDS, RULE_MODES } from "./params.js";
import type { RuleId, RuleMode } from "./params.js";
import type { RuleCommit, RuleDefinition, RuleFinding, RuleNeed } from "./types.js";
import { waiverApplies } from "./waiver.js";
import type { RuleWaiver } from "./waiver.js";

/** One rule as written in configuration: a mode, or a mode with the rule's parameters. */
export type RuleSetting =
  RuleMode | (Readonly<Record<string, unknown>> & { readonly mode: RuleMode });

/** The `rules:` map of one repository. A rule that is not named is off. */
export type RulesConfig = { readonly [Id in RuleId]?: RuleSetting | undefined };

/**
 * What the rules read besides the snapshot. Like every other gate input it
 * is bound to the commit it was read for: facts for any other commit count
 * as not read, so a stale file list can never satisfy a rule.
 */
export interface RuleFacts {
  /** The head commit `files` and `commits` were read at. */
  readonly head: string;
  readonly files: Readable<readonly ChangedFile[]>;
  readonly commits: Readable<readonly RuleCommit[]>;
  /** Waivers in force for this pull request. Unreadable: no rule counts as waived. */
  readonly waivers: Readable<readonly RuleWaiver[]>;
  /** Hail's own accounts and the other listed bots, for bots the forge does not flag. */
  readonly bots: BotAccounts;
}

/** Thrown for a `rules:` map that names an unknown rule, mode or parameter. Configuration loading refuses the same things first. */
export class RuleConfigError extends Error {
  override readonly name = "RuleConfigError";
}

/** What an advisory rule has to say about one head. Posted once per (`reason`, `head`); it never blocks. */
export interface RuleAdvisory {
  readonly rule: RuleId;
  /** The idempotency reason, `rule-<id>`. */
  readonly reason: string;
  readonly head: string;
  readonly what: string;
  readonly why: string;
  readonly actions: readonly string[];
  readonly findings: readonly RuleFinding[];
}

/** An advisory rule in the gate: its `check` always passes; `advise` says what to post, or null to stay silent. */
export type AdvisoryRulePredicate = AdvisoryPredicate & {
  readonly rule: RuleId;
  advise(snapshot: PrSnapshot): RuleAdvisory | null;
};

/** The predicates built from one repository's rules. */
export interface RulePredicates {
  /**
   * Blocking predicates in catalogue order, those that wait for an approval
   * last. They go after the built-in predicates and before plugin predicates.
   */
  readonly required: readonly InvariantPredicate[];
  readonly advisory: readonly AdvisoryRulePredicate[];
}

/** The predicate id and blocker reason of a rule. Never contains `/`, so it cannot collide with a plugin predicate. */
export function rulePredicateId(rule: RuleId): string {
  return `rule-${rule}`;
}

const SNAPSHOT_NEEDS = [
  "pr",
  "labels",
  "approval",
  "approverRoles",
  "checks",
] as const satisfies readonly SnapshotField[];

type Judged =
  | { readonly kind: "met" }
  | { readonly kind: "waived" }
  | { readonly kind: "findings"; readonly findings: readonly RuleFinding[] }
  | {
      readonly kind: "unreadable";
      readonly rateLimited: boolean;
      readonly what: string;
      readonly retryAt?: Date;
    }
  | { readonly kind: "error" };

/** A read that failed, as a judgement. A rate limit keeps the time the code host said to come back. */
function notRead(source: Readable<unknown>, what: string): Judged {
  if (source.ok || source.why !== "rate-limited") {
    return { kind: "unreadable", rateLimited: false, what };
  }
  return {
    kind: "unreadable",
    rateLimited: true,
    what,
    ...(source.retryAt === undefined ? {} : { retryAt: source.retryAt }),
  };
}

/** Judges one rule on one snapshot. Never throws: a rule that does is reported as `error`. */
function judge(
  rule: RuleDefinition,
  params: unknown,
  facts: RuleFacts,
  snapshot: PrSnapshot,
): Judged {
  const pr = snapshot.pr;
  if (!pr.ok) return notRead(pr, "pr");
  const head = pr.value.headSha;
  if (
    facts.waivers.ok &&
    facts.waivers.value.some((waiver) => waiverApplies(waiver, rule, snapshot, head))
  ) {
    return { kind: "waived" };
  }
  const stale = facts.head !== head;
  const values: { -readonly [Key in keyof RuleFactValues]: RuleFactValues[Key] } = {
    bots: facts.bots,
  };
  const sources: Readonly<Record<RuleNeed, Readable<unknown>>> = {
    pr,
    labels: snapshot.labels,
    approval: snapshot.approval,
    approverRoles: snapshot.approverRoles,
    files: facts.files,
    commits: facts.commits,
    checks: snapshot.checks,
  };
  const spare =
    facts.files.ok && !stale ? (rule.unneeded?.(facts.files.value, params as never) ?? []) : [];
  for (const need of rule.needs) {
    if (spare.includes(need)) continue;
    const source = sources[need];
    const hostRead = need === "files" || need === "commits";
    if (!source.ok) return notRead(source, need);
    if (hostRead && stale) return { kind: "unreadable", rateLimited: false, what: need };
    Object.assign(values, { [need]: source.value });
  }
  try {
    const outcome = evaluateRule(rule.id, params, values, spare);
    if (outcome.kind === "unreadable") {
      return { kind: "unreadable", rateLimited: false, what: outcome.missing.join(", ") };
    }
    return outcome.findings.length === 0
      ? { kind: "met" }
      : { kind: "findings", findings: outcome.findings };
  } catch {
    return { kind: "error" };
  }
}

function requiredPredicate(
  rule: RuleDefinition,
  params: unknown,
  facts: RuleFacts,
): InvariantPredicate {
  const id = rulePredicateId(rule.id);
  const waits = rule.waitsForApproval === true;
  const block = (reason: string, message: string, stop: "wait" | "refuse" | "park"): Blocker => ({
    predicate: id,
    reason,
    message,
    stop,
  });
  return {
    id,
    // A rule that can do without some facts is asked even when those cannot be read.
    inputs: [
      "pr",
      ...SNAPSHOT_NEEDS.filter(
        (need) => need !== "pr" && rule.unneeded === undefined && rule.needs.includes(need),
      ),
    ],
    onUnreadable: "wait",
    onFail: waits ? "park" : "refuse",
    recheckAtMerge: true,
    check(snapshot) {
      const judged = judge(rule, params, facts, snapshot);
      switch (judged.kind) {
        case "met":
        case "waived":
          return "pass";
        case "unreadable":
          return {
            ...block(
              judged.rateLimited ? "rate-limited" : `${id}-unreadable`,
              `Could not read ${judged.what} for the current commit, which the rule "${rule.id}" needs.`,
              "wait",
            ),
            ...(judged.retryAt === undefined ? {} : { retryAt: judged.retryAt }),
          };
        case "error":
          return block(
            "rule-error",
            `The rule "${rule.id}" failed to run, so Hail stopped rather than guess.`,
            "refuse",
          );
        case "findings": {
          const [first, ...rest] = judged.findings;
          const more = rest.length === 0 ? "" : ` (and ${String(rest.length)} more)`;
          const message = `${rule.notice.what} ${first?.message ?? ""}${more}`.trim();
          if (first?.before !== undefined)
            return block(first.before.reason, message, first.before.stop);
          if (!waits) return block(id, message, "refuse");
          const paths = judged.findings.flatMap((finding) => finding.paths ?? []);
          const ask = { id, ...(paths.length === 0 ? {} : { paths }) };
          return { ...block(id, message, "park"), asks: [ask] };
        }
      }
    },
  };
}

function advisoryPredicate(
  rule: RuleDefinition,
  params: unknown,
  facts: RuleFacts,
): AdvisoryRulePredicate {
  const id = rulePredicateId(rule.id);
  return {
    id,
    rule: rule.id,
    advisory: true,
    // Declares no inputs and always passes: nothing about an advisory rule can hold a merge.
    inputs: [],
    onUnreadable: "pass",
    onFail: "skip",
    check: () => "pass",
    advise(snapshot) {
      const judged = judge(rule, params, facts, snapshot);
      if (judged.kind !== "findings" || !snapshot.pr.ok) return null;
      if (judged.findings.some(({ before }) => before?.stop === "wait")) return null;
      return {
        rule: rule.id,
        reason: id,
        head: snapshot.pr.value.headSha,
        what: rule.notice.what,
        why: rule.notice.why,
        actions: rule.notice.actions,
        findings: judged.findings,
      };
    },
  };
}

/**
 * Turns a repository's `rules:` map into gate predicates for one decision.
 *
 * Invariants:
 * - `off` (and every rule not named) yields nothing: the rule is not evaluated.
 * - `required` yields a blocking predicate bound to the head: it passes only
 *   when the rule is met, or validly waived, on facts read for the commit the
 *   snapshot shows, and it is checked again at the merge point. Anything it
 *   could not read is a `wait` (the gate bounds the attempts), never a pass;
 *   a rule that fails to run is a `refuse`.
 * - A required rule that only an approval can meet is a `park`. It comes after
 *   every rule that refuses, because the first blocker decides: a quiet wait
 *   must not hide something the author can put right now.
 * - `advisory` yields a predicate that always passes. Its `advise` reports
 *   findings for one notice per head and is silent on anything unreadable.
 * - An unknown rule id, mode or parameter throws {@link RuleConfigError}.
 *
 * Pass `required` after the built-in predicates to `composeGate`, so no rule
 * is asked before consent and holds are.
 */
export function toRulePredicates(config: RulesConfig, facts: RuleFacts): RulePredicates {
  for (const key of Object.keys(config)) {
    if (!isRuleId(key)) throw new RuleConfigError(`unknown rule "${key}"`);
  }
  const refusing: InvariantPredicate[] = [];
  const waiting: InvariantPredicate[] = [];
  const advisory: AdvisoryRulePredicate[] = [];
  for (const id of RULE_IDS) {
    const setting = config[id];
    if (setting === undefined) continue;
    const { mode, ...params } = typeof setting === "string" ? { mode: setting } : setting;
    if (!RULE_MODES.includes(mode)) throw new RuleConfigError(`rule "${id}": unknown mode`);
    if (mode === "off") continue;
    const rule = RULE_CATALOGUE[id] as unknown as RuleDefinition;
    const parsed = rule.params.safeParse(params);
    if (!parsed.success) {
      const where = parsed.error.issues.map((issue) => issue.path.join(".") || "(parameters)");
      throw new RuleConfigError(`rule "${id}": invalid parameter(s): ${where.join(", ")}`);
    }
    if (mode === "advisory") advisory.push(advisoryPredicate(rule, parsed.data, facts));
    else {
      const list = rule.waitsForApproval === true ? waiting : refusing;
      list.push(requiredPredicate(rule, parsed.data, facts));
    }
  }
  return { required: [...refusing, ...waiting], advisory };
}

/** What the advisory rules have to say about this snapshot, in catalogue order. Empty when there is nothing to post. */
export function ruleAdvisories(
  predicates: readonly AdvisoryRulePredicate[],
  snapshot: PrSnapshot,
): RuleAdvisory[] {
  return predicates.flatMap((predicate) => predicate.advise(snapshot) ?? []);
}

/**
 * The catalogue's notice wording as a policy with notice templates, keyed by
 * each rule's blocker reason, for `applyNoticeTemplates`. `waiveCommand` is
 * the configured command word; with it, a waivable rule's notice also says
 * who can waive it.
 */
export function ruleNoticePolicy(waiveCommand?: string): LoadedPolicy {
  const noticeTemplates: Record<string, NoticeTemplate> = {};
  for (const id of RULE_IDS) {
    const rule = RULE_CATALOGUE[id] as unknown as RuleDefinition;
    const waive =
      waiveCommand === undefined || rule.waivableBy === "nobody"
        ? []
        : [
            `${rule.waivableBy === "operator" ? "An operator" : "A maintainer"} can waive this rule for the current commit by commenting \`${waiveCommand} ${id}\`.`,
          ];
    const reason = rulePredicateId(id);
    const wording = { why: rule.notice.why, actions: [...rule.notice.actions, ...waive] };
    noticeTemplates[reason] = wording;
    // A wait for an approval says something only when it ends.
    if (rule.waitsForApproval === true) noticeTemplates[`${reason}-expired`] = wording;
  }
  return {
    name: "rules",
    source: "built-in",
    definition: Object.freeze({ name: "rules", noticeTemplates: Object.freeze(noticeTemplates) }),
  };
}

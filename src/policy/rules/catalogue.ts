import {
  changelogFragmentRequired,
  dependencyAddedNeedsApproval,
  forbiddenPaths,
  lockfileOnlyChange,
  noNewSkipMarkers,
  testsChangedWithSource,
  visualApproval,
} from "./fileRules.js";
import { RULE_IDS } from "./params.js";
import type { RuleId } from "./params.js";
import {
  branchNaming,
  commitSignoff,
  conventionalTitle,
  descriptionNotEmpty,
  humanApprovals,
  linkedIssue,
  requiredLabels,
} from "./prRules.js";
import type { RuleContext, RuleDefinition, RuleFinding, RuleNeed } from "./types.js";

/**
 * Every optional rule, by id. The mapped type makes the compiler refuse a
 * catalogue that lacks a rule with a parameter schema, or files a rule under
 * another rule's id.
 */
export const RULE_CATALOGUE: { readonly [Id in RuleId]: RuleDefinition<Id> } = Object.freeze({
  "conventional-title": conventionalTitle,
  "description-not-empty": descriptionNotEmpty,
  "linked-issue": linkedIssue,
  "required-labels": requiredLabels,
  "branch-naming": branchNaming,
  "human-approvals": humanApprovals,
  "tests-changed-with-source": testsChangedWithSource,
  "changelog-fragment-required": changelogFragmentRequired,
  "forbidden-paths": forbiddenPaths,
  "dependency-added-needs-approval": dependencyAddedNeedsApproval,
  "visual-approval": visualApproval,
  "lockfile-only-change": lockfileOnlyChange,
  "no-new-skip-markers": noNewSkipMarkers,
  "commit-signoff": commitSignoff,
});

/** The catalogue as a list, in documentation order. */
export const RULES: readonly RuleDefinition[] = RULE_IDS.map(
  (id) => RULE_CATALOGUE[id] as unknown as RuleDefinition,
);

/** The facts a rule may be given. Absent keys are facts that were not read. */
export type RuleFactValues = Partial<Pick<RuleContext, RuleNeed>> & Pick<RuleContext, "bots">;

/** The outcome of one rule: its findings, or what could not be read (a declared fact, or a part of one). */
export type RuleOutcome =
  | { readonly kind: "evaluated"; readonly findings: readonly RuleFinding[] }
  | { readonly kind: "unreadable"; readonly missing: readonly string[] };

/**
 * Evaluates one rule over the facts that were read.
 *
 * Invariants: the rule runs only when every fact it declares is present, so
 * "could not read" is reported as such and never judged as "nothing there";
 * the rule sees only its declared facts (reading another throws); and
 * `rawParams` is validated by the rule's strict schema, so an unknown or
 * malformed parameter throws instead of being ignored.
 */
export function evaluateRule<Id extends RuleId>(
  id: Id,
  rawParams: unknown,
  facts: RuleFactValues,
  /** What the rule's `unneeded` named. The rule cannot read these. */
  spare: readonly RuleNeed[] = [],
): RuleOutcome {
  const rule = RULE_CATALOGUE[id];
  const missing = rule.needs.filter((need) => facts[need] === undefined && !spare.includes(need));
  if (missing.length > 0) return { kind: "unreadable", missing };
  const context = { bots: facts.bots } as Record<string, unknown>;
  for (const need of [
    "pr",
    "labels",
    "approval",
    "approverRoles",
    "files",
    "commits",
    "checks",
  ] as const) {
    Object.defineProperty(context, need, {
      enumerable: true,
      get: (): unknown => {
        if (!rule.needs.includes(need) || spare.includes(need)) {
          throw new TypeError(`rule "${id}" read "${need}" without declaring it`);
        }
        return facts[need];
      },
    });
  }
  const params = rule.params.parse(rawParams);
  const answer = rule.check(context as unknown as RuleContext, params);
  return "unread" in answer
    ? { kind: "unreadable", missing: [answer.unread] }
    : { kind: "evaluated", findings: answer };
}

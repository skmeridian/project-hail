import {
  changelogFragmentRequired,
  dependencyAddedNeedsApproval,
  forbiddenPaths,
  lockfileOnlyChange,
  noNewSkipMarkers,
  testsChangedWithSource,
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
  "lockfile-only-change": lockfileOnlyChange,
  "no-new-skip-markers": noNewSkipMarkers,
  "commit-signoff": commitSignoff,
});

/** The catalogue as a list, in documentation order. */
export const RULES: readonly RuleDefinition[] = RULE_IDS.map(
  (id) => RULE_CATALOGUE[id] as unknown as RuleDefinition,
);

/** The facts a rule may be given. Absent keys are facts that were not read. */
export type RuleFactValues = Partial<Pick<RuleContext, RuleNeed>> & Pick<RuleContext, "botLogins">;

/** The outcome of one rule: its findings, or the declared facts that were missing. */
export type RuleOutcome =
  | { readonly kind: "evaluated"; readonly findings: readonly RuleFinding[] }
  | { readonly kind: "unreadable"; readonly missing: readonly RuleNeed[] };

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
): RuleOutcome {
  const rule = RULE_CATALOGUE[id];
  const missing = rule.needs.filter((need) => facts[need] === undefined);
  if (missing.length > 0) return { kind: "unreadable", missing };
  const context = { botLogins: facts.botLogins } as Record<string, unknown>;
  for (const need of ["pr", "labels", "approval", "files", "commits"] as const) {
    Object.defineProperty(context, need, {
      enumerable: true,
      get: (): unknown => {
        if (!rule.needs.includes(need)) {
          throw new TypeError(`rule "${id}" read "${need}" without declaring it`);
        }
        return facts[need];
      },
    });
  }
  const params = rule.params.parse(rawParams);
  return { kind: "evaluated", findings: rule.check(context as unknown as RuleContext, params) };
}

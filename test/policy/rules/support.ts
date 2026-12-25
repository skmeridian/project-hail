import type { ChangedFile, PullRequest } from "../../../src/forge/types.js";
import { evaluateRule } from "../../../src/policy/rules/index.js";
import type { RuleFactValues, RuleFinding, RuleId } from "../../../src/policy/rules/index.js";
import { HEAD, snapshot } from "../fixtures.js";

/** The fixture pull request with some fields replaced. */
export function pullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  const base = snapshot().pr;
  if (!base.ok) throw new Error("fixture pull request is unreadable");
  return { ...base.value, headSha: HEAD, ...overrides };
}

/** A changed file with a diff that adds the given lines. */
export function added(path: string, ...lines: string[]): ChangedFile {
  return {
    path,
    status: "added",
    patch: ["@@ -0,0 +1 @@", ...lines.map((l) => `+${l}`)].join("\n"),
  };
}

/** The findings of one rule, failing the test when the rule could not be evaluated. */
export function findings(
  id: RuleId,
  params: unknown,
  facts: Partial<RuleFactValues>,
): readonly RuleFinding[] {
  const outcome = evaluateRule(id, params, {
    bots: { ids: ["u-hail-bot[bot]"], logins: ["hail-bot[bot]"] },
    ...facts,
  });
  if (outcome.kind !== "evaluated") throw new Error(`unreadable: ${outcome.missing.join(", ")}`);
  return outcome.findings;
}

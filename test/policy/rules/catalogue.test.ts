import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  evaluateRule,
  isRuleId,
  RULE_CATALOGUE,
  RULE_IDS,
  RULE_PARAMS,
  RULES,
} from "../../../src/policy/rules/index.js";
import type { RuleFactValues, RuleNeed } from "../../../src/policy/rules/index.js";
import { pullRequest } from "./support.js";

/** Parameters that make every rule loadable: the required ones, nothing else. */
const REQUIRED: Readonly<Record<string, unknown>> = {
  "required-labels": { labels: ["ready"] },
  "branch-naming": { patterns: ["feature/*"] },
  "forbidden-paths": { paths: ["infra/**"] },
  "visual-approval": { paths: ["images/**"] },
};

const ALL: Required<RuleFactValues> = {
  bots: { ids: [], logins: [] },
  pr: pullRequest(),
  labels: [],
  approval: { state: "none", approvers: [] },
  approverRoles: [],
  files: [],
  commits: [],
  checks: [],
};

describe("the rules catalogue", () => {
  it("has one frozen rule per parameter schema, off by default, with a complete notice", () => {
    assert.deepEqual(
      RULES.map((rule) => rule.id),
      [...RULE_IDS],
    );
    for (const rule of RULES) {
      assert.equal(RULE_CATALOGUE[rule.id], rule);
      assert.equal(rule.params, RULE_PARAMS[rule.id]);
      assert.equal(rule.defaultMode, "off");
      assert.ok(Object.isFrozen(rule));
      assert.match(rule.id, /^[a-z][a-z0-9-]*$/u);
      for (const text of [rule.title, rule.notice.what, rule.notice.why, ...rule.notice.actions]) {
        assert.ok(text.trim().length > 0 && !/[\r\n]/u.test(text), rule.id);
      }
      assert.ok(rule.notice.actions.length > 0, rule.id);
      assert.ok(rule.needs.length > 0, rule.id);
    }
    assert.equal(isRuleId("conventional-title"), true);
    assert.equal(isRuleId("toString"), false);
  });

  it("documents exactly the parameters each schema has", () => {
    for (const rule of RULES) {
      const shape = Object.keys(RULE_PARAMS[rule.id].shape).sort();
      assert.deepEqual(Object.keys(rule.paramHelp).sort(), shape, rule.id);
    }
  });

  it("never marks a rule about the title, labels, approvals or history as fixable", () => {
    for (const rule of RULES) {
      if (rule.fixable) assert.deepEqual(rule.needs, ["files"], rule.id);
    }
  });

  it("rejects an unknown or malformed parameter", () => {
    for (const rule of RULES) {
      const params = { ...(REQUIRED[rule.id] as object | undefined), surprise: 1 };
      assert.throws(() => evaluateRule(rule.id, params, ALL), rule.id);
    }
    assert.throws(() => evaluateRule("human-approvals", { count: 0 }, ALL));
    assert.throws(() => evaluateRule("forbidden-paths", {}, ALL));
  });

  it("runs every rule on exactly the facts it declares", () => {
    for (const rule of RULES) {
      const facts: Record<string, unknown> = { bots: { ids: [], logins: [] } };
      for (const need of rule.needs) facts[need] = ALL[need];
      const outcome = evaluateRule(rule.id, REQUIRED[rule.id] ?? {}, facts as RuleFactValues);
      assert.equal(outcome.kind, "evaluated", rule.id);
    }
  });

  it("reports a missing fact as unreadable instead of judging without it", () => {
    for (const rule of RULES) {
      for (const need of rule.needs) {
        const facts = { ...ALL, [need]: undefined } as RuleFactValues;
        const outcome = evaluateRule(rule.id, REQUIRED[rule.id] ?? {}, facts);
        assert.deepEqual(outcome, { kind: "unreadable", missing: [need] }, rule.id);
      }
    }
    const none: readonly RuleNeed[] = ["pr", "approval", "approverRoles", "files"];
    assert.deepEqual(
      evaluateRule("dependency-added-needs-approval", {}, { bots: { ids: [], logins: [] } }),
      {
        kind: "unreadable",
        missing: none,
      },
    );
  });
});

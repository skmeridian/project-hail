import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  PolicyDefinitionError,
  SNAPSHOT_FIELDS,
  definePolicy,
  globToRegExp,
  policyApi,
  validatePolicy,
} from "../../src/policy/index.js";
import type { PolicyDefinition, PolicyGatePredicate } from "../../src/policy/index.js";
import { files, snapshot } from "./fixtures.js";

const predicate: PolicyGatePredicate = {
  id: "not-draft",
  description: "Drafts do not merge.",
  inputs: ["pr"],
  onUnreadable: "refuse",
  onFail: "wait",
  check: () => "pass",
};

describe("validatePolicy", () => {
  it("accepts a complete definition", () => {
    const definition: PolicyDefinition = {
      name: "house-rules",
      gatePredicates: [{ ...predicate, onFail: { route: "run.update-branch" }, order: 2 }],
      reviewRules: [{ id: "r", description: "d", apply: () => null }],
      riskyChangeRules: [{ id: "r", description: "d", requires: "finding", matches: () => false }],
      skipRules: [{ id: "r", description: "d", stage: "internal-review", skip: () => false }],
      noticeTemplates: { hold: { why: "Held.", actions: ["Remove the hold."] } },
    };
    assert.deepEqual(validatePolicy(definition), []);
  });

  it("rejects a predicate that does not declare what an unreadable input means", () => {
    const { onUnreadable, ...undeclared } = predicate;
    assert.equal(onUnreadable, "refuse");
    const problems = validatePolicy({ name: "p", gatePredicates: [undeclared] });
    assert.equal(problems.length, 1);
    assert.match(problems[0] ?? "", /onUnreadable must be declared/);
  });

  it("rejects duplicate ids, unknown keys, bad names and bad shapes, reporting all of them", () => {
    const problems = validatePolicy({
      name: "Bad Name",
      removePredicates: ["consent"],
      gatePredicates: [
        predicate,
        { ...predicate, inputs: ["secrets"], onFail: { route: "run.everything" }, order: 1.5 },
      ],
      skipRules: [{ id: "s", description: "multi\nline", stage: "fix", skip: true }],
      noticeTemplates: { hold: { why: "", actions: "none", title: "x" } },
    });
    for (const expected of [
      /name must be a lowercase name/,
      /unknown key "removePredicates"/,
      /"not-draft" is used twice/,
      /inputs must be an array of snapshot field names/,
      /onFail must be/,
      /order must be an integer/,
      /description must be one line/,
      /stage must be/,
      /skip must be a function/,
      /may only have "why" and "actions"/,
      /why must be one line/,
      /actions must be an array/,
    ]) {
      assert.ok(
        problems.some((problem) => expected.test(problem)),
        `missing problem ${String(expected)} in ${JSON.stringify(problems)}`,
      );
    }
    assert.deepEqual(validatePolicy(null), ["a policy definition must be an object"]);
  });

  it("knows every snapshot field", () => {
    const snapshotFields = Object.keys(snapshot()).filter(
      (key) => !["ref", "threadKey", "takenAt"].includes(key),
    );
    assert.deepEqual([...SNAPSHOT_FIELDS].sort(), snapshotFields.sort());
  });
});

describe("definePolicy", () => {
  it("throws every problem and freezes a valid definition deeply", () => {
    assert.throws(
      () => definePolicy({ name: "UPPER", reviewRules: [] }),
      (error) => error instanceof PolicyDefinitionError && error.problems.length === 1,
    );
    const definition = definePolicy({ name: "p", gatePredicates: [{ ...predicate }] });
    assert.ok(Object.isFrozen(definition));
    assert.ok(Object.isFrozen(definition.gatePredicates?.[0]));
    assert.ok(Object.isFrozen(policyApi));
  });
});

describe("path helpers", () => {
  it("matches globs without crossing directories unless asked", () => {
    assert.ok(policyApi.matchesAny("docs/guide/intro.md", ["docs/**"]));
    assert.ok(policyApi.matchesAny("README.md", ["**/*.md"]));
    assert.ok(policyApi.matchesAny("src/a/b.md", ["**/*.md"]));
    assert.ok(!policyApi.matchesAny("docs/guide/intro.md", ["docs/*"]));
    assert.ok(!policyApi.matchesAny("mydocs/intro.md", ["docs/**"]));
    assert.ok(!policyApi.matchesAny("docs/a.mdx", ["docs/*.md"]));
    assert.ok(policyApi.matchesAny("a+b(1).txt", ["a+b(?).txt"]));
    assert.ok(!policyApi.matchesAny("Docs/a.md", ["docs/**"]));
    assert.throws(() => globToRegExp(""), RangeError);
  });

  it("counts both sides of a rename and never treats an empty change as matching", () => {
    const renamed = [
      { path: "docs/new.md", status: "renamed" as const, previousPath: "src/secret.ts" },
    ];
    assert.deepEqual(policyApi.changedPaths(renamed), ["docs/new.md", "src/secret.ts"]);
    assert.equal(policyApi.allPathsMatch(renamed, ["docs/**"]), false);
    assert.equal(policyApi.anyPathMatches(renamed, ["src/**"]), true);
    assert.equal(policyApi.allPathsMatch(files("docs/a.md", "docs/b/c.md"), ["docs/**"]), true);
    assert.equal(policyApi.allPathsMatch([], ["**"]), false);
  });

  it("reads a field's value only when it is readable", () => {
    assert.deepEqual(policyApi.readValue(snapshot().labels), ["bot"]);
    assert.equal(policyApi.readValue({ ok: false, why: "unreadable" }), undefined);
  });
});

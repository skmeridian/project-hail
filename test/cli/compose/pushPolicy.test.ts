import assert from "node:assert/strict";
import { test } from "node:test";

import { toPushPolicy } from "../../../src/cli/compose/pushPolicy.js";
import { configFor } from "../../../src/config/resolve.js";
import { parseConfig } from "../../../src/config/parse.js";
import { pathMatcher } from "../../../src/workspace/glob.js";
import type { PushPolicy } from "../../../src/workspace/policy.js";
import { minimal } from "../../config/fixtures.js";

function policy(settings: Record<string, unknown> = {}): PushPolicy {
  const raw = minimal();
  raw["defaults"] = { ...(raw["defaults"] as Record<string, unknown>), ...settings };
  const repo = configFor(parseConfig(raw), "octo-org/widgets");
  assert.ok(repo !== undefined);
  return toPushPolicy(repo);
}

test("with nothing configured, tests and what runs them are guarded", () => {
  const found = policy();
  const harness = pathMatcher(found.harnessPaths);
  for (const path of ["package.json", "packages/a/package.json", "vitest.config.ts", "tox.ini"]) {
    assert.ok(harness(path), path);
  }
  const tests = pathMatcher(found.testPaths);
  for (const path of ["test/a.ts", "src/widget.test.ts", "pkg/widget_test.go", "tests/test_a.py"]) {
    assert.ok(tests(path), path);
  }
  for (const path of ["src/widget.ts", "docs/testing.md", "src/latest.ts"]) {
    assert.ok(!harness(path) && !tests(path), path);
  }
  assert.equal(found.mayChangeTests, false);
  assert.equal(found.maxChangedLines, 300);
});

test("only the operator's allow list lifts a guard, one at a time", () => {
  const harness = policy({ fix: { allow: ["harness-changes"] } });
  assert.deepEqual([harness.harnessPaths, harness.mayChangeTests], [[], false]);
  const tests = policy({ fix: { allow: ["test-changes"] } });
  assert.ok(tests.harnessPaths.length > 0 && tests.mayChangeTests === true);
});

test("allowing test helpers opens neither workflows nor test configuration", () => {
  const found = policy({ fix: { allow: ["test-helpers"] } });
  assert.deepEqual([found.mayChangeTestHelpers, found.mayChangeTests], [true, false]);
  const harness = pathMatcher(found.harnessPaths);
  for (const path of [".github/workflows/ci.yml", "vitest.config.ts", "package.json"]) {
    assert.ok(harness(path), path);
  }
  assert.equal(policy().mayChangeTestHelpers, false);
});

test("the older line cap can only tighten", () => {
  assert.equal(policy({ fix: { max_changed_lines: 40 } }).maxChangedLines, 40);
  assert.equal(policy({ fix: { max_changed_lines: 900 } }).maxChangedLines, 300);
});

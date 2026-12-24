import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isGlob, matchesAny, matchesGlob } from "../../../src/pipeline/checks/index.js";

describe("matchesGlob", () => {
  const cases: readonly (readonly [pattern: string, name: string, expected: boolean])[] = [
    ["build", "build", true],
    ["build", "Build", false],
    ["build", "build ", false],
    ["build", "rebuild", false],
    ["", "", true],
    ["", "x", false],
    ["*", "", true],
    ["*", "anything at all", true],
    ["test *", "test (node 22)", true],
    ["test *", "test", false],
    ["test (node ??)", "test (node 22)", true],
    ["test (node ??)", "test (node 2)", false],
    ["*lint*", "eslint / run", true],
    ["a*b*c", "a-b-b-c", true],
    ["a*b*c", "a-b-b", false],
    ["a**c", "ac", true],
    ["?", "", false],
    ["?", "é", true],
    // Regular-expression characters are literals.
    ["a.c", "abc", false],
    ["a.c", "a.c", true],
    ["(x)+[y]", "(x)+[y]", true],
    ["^build$", "build", false],
    // A star in the name is only matched by a wildcard.
    ["a?c", "a*c", true],
  ];
  for (const [pattern, name, expected] of cases) {
    it(`${JSON.stringify(pattern)} vs ${JSON.stringify(name)} is ${String(expected)}`, () => {
      assert.equal(matchesGlob(pattern, name), expected);
    });
  }

  it("stays fast on a pattern that would make a backtracking matcher explode", () => {
    const started = Date.now();
    assert.equal(matchesGlob(`${"*a".repeat(40)}b`, "a".repeat(2000)), false);
    assert.ok(Date.now() - started < 2000);
  });
});

describe("isGlob and matchesAny", () => {
  it("recognises wildcards only", () => {
    assert.equal(isGlob("build"), false);
    assert.equal(isGlob("build.[x]"), false);
    assert.equal(isGlob("build*"), true);
    assert.equal(isGlob("buil?"), true);
  });

  it("an empty pattern list matches nothing", () => {
    assert.equal(matchesAny([], "build"), false);
    assert.equal(matchesAny(["lint", "build*"], "build (x)"), true);
    assert.equal(matchesAny(["lint", "test*"], "build"), false);
  });
});

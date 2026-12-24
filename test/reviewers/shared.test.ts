import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  actorMatcher,
  commitMatchesHead,
  compilePattern,
  isAfter,
  normaliseLogin,
  ReviewerSpecError,
  scannable,
  windowElapsed,
} from "../../src/reviewers/shared.js";
import { at, HEAD, OLD } from "./helpers.js";

describe("normaliseLogin and actorMatcher", () => {
  it("ignores case, padding and a [bot] suffix", () => {
    assert.equal(normaliseLogin("  Review-Helper[bot] "), "review-helper");
    const mine = actorMatcher("r", ["Review-Helper[bot]"]);
    assert.equal(mine({ login: "review-helper" }), true);
    assert.equal(mine({ login: "REVIEW-HELPER[bot]" }), true);
    assert.equal(mine({ login: "review-helper-2" }), false);
    assert.equal(mine({ login: "" }), false);
  });

  it("refuses an empty or blank account list", () => {
    assert.throws(() => actorMatcher("r", []), ReviewerSpecError);
    assert.throws(() => actorMatcher("r", ["alice", " "]), ReviewerSpecError);
    assert.throws(() => actorMatcher("r", ["[bot]"]), ReviewerSpecError);
  });
});

describe("commitMatchesHead", () => {
  const cases: [string, string, boolean][] = [
    [HEAD, HEAD, true],
    [HEAD.slice(0, 7), HEAD, true],
    [HEAD.slice(0, 12).toUpperCase(), HEAD, true],
    [HEAD.slice(0, 6), HEAD, false],
    [OLD.slice(0, 7), HEAD, false],
    [`${HEAD}0`, HEAD, false],
    ["", HEAD, false],
    ["zzzzzzz", HEAD, false],
    [HEAD.slice(1, 9), HEAD, false],
  ];
  for (const [named, head, expected] of cases) {
    it(`${named === "" ? "(empty)" : named.slice(0, 14)} -> ${String(expected)}`, () => {
      assert.equal(commitMatchesHead(named, head), expected);
    });
  }
});

describe("compilePattern", () => {
  it("compiles case-insensitive, multi-line patterns", () => {
    const p = compilePattern("r", "p", "^all clear$");
    assert.equal(p.test("intro\nALL CLEAR\nbye"), true);
  });

  it("refuses empty, over-long and invalid sources", () => {
    assert.throws(() => compilePattern("r", "p", ""), ReviewerSpecError);
    assert.throws(() => compilePattern("r", "p", "a".repeat(501)), ReviewerSpecError);
    assert.throws(() => compilePattern("r", "p", "("), /not a valid regular expression/u);
  });

  it("requires the capture groups a caller depends on", () => {
    assert.throws(() => compilePattern("r", "p", "commit [0-9a-f]+", 1), /capture group/u);
    assert.equal(compilePattern("r", "p", "commit ([0-9a-f]+)", 1).exec("commit abc")?.[1], "abc");
  });
});

describe("scannable", () => {
  it("normalises CR and CRLF line ends and bounds the length", () => {
    assert.equal(scannable("a\r\nb\rc\n"), "a\nb\nc\n");
    assert.equal(scannable("x".repeat(70_000)).length, 65_536);
  });
});

describe("isAfter and windowElapsed", () => {
  const floor = Date.parse(at(10));
  it("is strict, and an unreadable time never counts once there is a floor", () => {
    assert.equal(isAfter(at(11), floor), true);
    assert.equal(isAfter(at(10), floor), false);
    assert.equal(isAfter("not a time", floor), false);
    assert.equal(isAfter(undefined, floor), false);
    assert.equal(isAfter("not a time", null), true);
  });

  it("a window of zero never elapses", () => {
    assert.equal(windowElapsed(floor, new Date(at(30)), 20), true);
    assert.equal(windowElapsed(floor, new Date(at(29)), 20), false);
    assert.equal(windowElapsed(floor, new Date(at(9999)), 0), false);
    assert.equal(windowElapsed(null, new Date(at(9999)), 20), false);
  });
});

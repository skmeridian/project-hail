import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  actorMatcher,
  commitMatchesHead,
  compilePattern,
  isAfter,
  ReviewerSpecError,
  scannable,
  windowElapsed,
} from "../../src/reviewers/shared.js";
import { at, HEAD, OLD } from "./helpers.js";

describe("actorMatcher", () => {
  const bot = { id: "9001", login: "review-helper[bot]", bot: true };
  const person = { id: "101", login: "alice", bot: false };

  it("matches by stable account id and account kind, never by login", () => {
    const mine = actorMatcher("r", [bot, person]);
    assert.equal(mine({ login: "review-helper[bot]", id: "9001", isBot: true }), true);
    assert.equal(mine({ login: "renamed[bot]", id: "9001", isBot: true }), true);
    assert.equal(mine({ login: "alice", id: "101", isBot: false }), true);
    // A forge that does not say whether an account is a bot: a person entry still matches by id.
    assert.equal(mine({ login: "alice", id: "101" }), true);
    assert.equal(mine({ login: "alice" }), false);
    assert.equal(mine({ login: "alice", id: "202", isBot: false }), false);
  });

  it("a human account never matches a bot reviewer", () => {
    const mine = actorMatcher("r", [bot]);
    for (const login of ["review-helper", "review-helper[bot]", "REVIEW-HELPER"]) {
      assert.equal(mine({ login }), false, login);
      assert.equal(mine({ login, id: "555", isBot: false }), false, login);
      assert.equal(mine({ login, id: "9001", isBot: false }), false, login);
      assert.equal(mine({ login, id: "9001" }), false, login);
    }
    // And a bot never matches a person entry.
    assert.equal(actorMatcher("r", [person])({ login: "alice", id: "101", isBot: true }), false);
  });

  it("refuses an empty list, a login in place of an id, and one id of two kinds", () => {
    assert.throws(() => actorMatcher("r", []), ReviewerSpecError);
    assert.throws(() => actorMatcher("r", [{ id: "alice", bot: false }]), ReviewerSpecError);
    assert.throws(() => actorMatcher("r", [{ id: "", bot: false }]), ReviewerSpecError);
    assert.throws(() => actorMatcher("r", [bot, { ...bot, bot: false }]), ReviewerSpecError);
  });
});

describe("commitMatchesHead", () => {
  const cases: [string, string, boolean][] = [
    [HEAD, HEAD, true],
    [HEAD.slice(0, 7), HEAD, true],
    [HEAD.slice(0, 12).toUpperCase(), HEAD, true],
    ["ab".repeat(32), "ab".repeat(32), true],
    ["ab".repeat(20), "ab".repeat(32), true],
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
    assert.equal(scannable("a\r\nb\rc\u2028d\u2029e\n"), "a\nb\nc\nd\ne\n");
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

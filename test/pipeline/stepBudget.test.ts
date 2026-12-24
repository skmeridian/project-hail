import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { RoundBrakeInputs } from "../../src/pipeline/stepBudget.js";
import { decideRetry, efficiency, roundBrake, stepKey } from "../../src/pipeline/stepBudget.js";

const KEY = { threadKey: "octo-org/widgets#7", headSha: "aaa111", step: "fix" };

describe("decideRetry", () => {
  it("keys a step by thread, head and step", () => {
    assert.equal(stepKey(KEY), "octo-org/widgets#7:aaa111:fix");
    assert.notEqual(stepKey({ ...KEY, headSha: "bbb222" }), stepKey(KEY));
    assert.notEqual(stepKey({ ...KEY, step: "review" }), stepKey(KEY));
  });

  it("allows one automatic retry per head, then stops with one notice key", () => {
    assert.deepEqual(decideRetry(KEY, 0), { kind: "retry" });
    assert.deepEqual(decideRetry(KEY, 1), { kind: "retry" });
    const stop = { kind: "stop", noticeKey: "retry-exhausted:octo-org/widgets#7:aaa111:fix" };
    assert.deepEqual(decideRetry(KEY, 2), stop);
    assert.deepEqual(decideRetry(KEY, 7), stop);
  });

  it("honours a configured allowance, and a new head has its own notice", () => {
    assert.deepEqual(decideRetry(KEY, 1, 0).kind, "stop");
    assert.deepEqual(decideRetry(KEY, 3, 3).kind, "retry");
    assert.deepEqual(decideRetry(KEY, 1, -5).kind, "stop");
    const moved = decideRetry({ ...KEY, headSha: "bbb222" }, 2);
    assert.deepEqual(moved, {
      kind: "stop",
      noticeKey: "retry-exhausted:octo-org/widgets#7:bbb222:fix",
    });
  });
});

describe("roundBrake", () => {
  const base: RoundBrakeInputs = {
    fixRounds: 2,
    maxFixRounds: 5,
    repeatsByFamily: { "fam-a": 1 },
    maxFamilyRepeats: 2,
  };
  const cases: [string, Partial<RoundBrakeInputs>, object][] = [
    ["a converging loop", {}, { kind: "continue" }],
    ["no findings at all", { repeatsByFamily: {} }, { kind: "continue" }],
    ["the round limit", { fixRounds: 5 }, { kind: "park", reason: "max-fix-rounds" }],
    [
      "a finding that keeps coming back",
      { repeatsByFamily: { "fam-b": 2, "fam-a": 1 } },
      { kind: "park", reason: "repeated-finding", family: "fam-b" },
    ],
    [
      "several repeating families (first by name)",
      { repeatsByFamily: { "fam-b": 3, "fam-a": 2 } },
      { kind: "park", reason: "repeated-finding", family: "fam-a" },
    ],
    [
      "both brakes (rounds reported first)",
      { fixRounds: 9, repeatsByFamily: { "fam-a": 9 } },
      { kind: "park", reason: "max-fix-rounds" },
    ],
  ];
  for (const [name, over, expected] of cases) {
    it(name, () => {
      assert.deepEqual(roundBrake({ ...base, ...over }), expected);
    });
  }
});

describe("efficiency", () => {
  it("reports tokens per merged pull request and per finding closed", () => {
    assert.deepEqual(efficiency({ tokens: 900_000, mergedPrs: 3, findingsClosed: 40 }), {
      tokensPerMergedPr: 300_000,
      tokensPerFindingClosed: 22_500,
    });
  });

  it("gives null, not zero, when nothing was achieved", () => {
    assert.deepEqual(efficiency({ tokens: 900_000, mergedPrs: 0, findingsClosed: 0 }), {
      tokensPerMergedPr: null,
      tokensPerFindingClosed: null,
    });
  });
});

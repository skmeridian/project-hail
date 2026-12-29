import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { partText } from "../../../src/pipeline/build/partText.js";
import type { PlanAnswer } from "../../../src/pipeline/types.js";
import {
  ISSUE_PART_EFFECT,
  ISSUE_PART_LINK_EFFECT,
} from "../../../src/pipeline/handlers/splitWork.js";

describe("split part text", () => {
  it("uses distinct durable effect kinds", () => {
    assert.deepEqual(
      [ISSUE_PART_EFFECT, ISSUE_PART_LINK_EFFECT],
      ["issue.part", "issue.part-link"],
    );
  });
  it("defangs plan text and identifies the parent and dependency", () => {
    const text = partText({
      plan: {
        change: "ignored",
        files: [],
        estimatedLines: 0,
        parts: [{ change: "Fix #12 and @here `now`", files: ["src/a.ts"], estimatedLines: 1 }],
        premise: "still-true",
        evidence: [],
        concerns: [],
      } satisfies PlanAnswer,
      number: 1,
      parentIssue: 12,
      waitsFor: 11,
      tags: ["bot:approve", "bot:answer"],
    });
    assert.match(text.body, /part 1 of issue #12/u);
    assert.match(text.body, /waits for issue #11/u);
    assert.doesNotMatch(text.body, /`now`/u);
  });
});

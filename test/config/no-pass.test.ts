import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { staffingOf } from "../../src/cli/compose/staffing.js";
import { checkConfig } from "../../src/config/check.js";
import { minimal } from "./fixtures.js";

describe("hail config check, for an external review that can never pass", () => {
  it("warns when a required external review has too few reviewers that can approve", () => {
    const comments = { type: "comment-pattern", accounts: ["5150"] };
    const reviewers = {
      mute: comments,
      able: { ...comments, approve_pattern: "^ok" },
      person: { type: "native-review", accounts: ["1002"] },
    };
    const warned = (chain: Record<string, unknown>, external = "required"): boolean => {
      const base = minimal();
      const defaults = {
        ...(base["defaults"] as Record<string, unknown>),
        external_review: chain,
        review: { external },
      };
      const check = checkConfig({ ...base, reviewers, defaults }, staffingOf);
      assert.equal(check.ok, true, JSON.stringify(check.problems));
      return check.warnings.some((warning) => warning.message.startsWith("can never pass"));
    };
    assert.equal(warned({ reviewers: ["mute"] }), true);
    assert.equal(warned({ reviewers: ["mute"] }, "advisory"), false);
    assert.equal(warned({ reviewers: ["able", "person"] }), false);
    assert.equal(warned({ reviewers: ["mute", "person"] }), true, "all must approve");
    assert.equal(warned({ reviewers: ["mute", "person"], mode: "any" }), false);
    const two = { mode: "quorum", quorum: 2 };
    assert.equal(warned({ reviewers: ["mute", "person"], ...two }), true);
    assert.equal(warned({ reviewers: ["mute", "able", "person"], ...two }), false);
  });
});

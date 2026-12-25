import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkConfig } from "../../src/config/check.js";
import { assertIssue, minimal } from "./fixtures.js";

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
      const check = checkConfig({ ...base, reviewers, defaults });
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

  it("warns once about a written approval that nothing ties to a commit", () => {
    const service = { type: "comment-pattern", accounts: ["5150"], approve_pattern: "^ok" };
    const warned = (patch: Record<string, unknown>, external = "required"): number => {
      const base = minimal();
      const chain = { external_review: { reviewers: ["service"] }, review: { external } };
      const defaults = { ...(base["defaults"] as Record<string, unknown>), ...chain };
      const repos = { "octo-org/widgets": {}, "octo-org/gears": {} };
      const reviewers = { service: { ...service, ...patch } };
      const check = checkConfig({ ...base, repos, reviewers, defaults });
      assert.equal(check.ok, true, JSON.stringify(check.problems));
      return check.warnings.filter(({ path }) => path === "reviewers.service.commit_pattern")
        .length;
    };
    assert.equal(warned({}), 1);
    assert.equal(warned({ commit_pattern: "^Reviewed commit: ([0-9a-f]{7,40})" }), 0);
    assert.equal(warned({ allow_time_bound_approval: true }), 1, "time binds nothing yet");
    assert.equal(warned({}, "advisory"), 0);
  });

  it("warns once about approving words that match in the middle of a sentence", () => {
    const warned = (approve_pattern: string, external = "required"): number => {
      const base = minimal();
      const chain = { external_review: { reviewers: ["service"] }, review: { external } };
      const defaults = { ...(base["defaults"] as Record<string, unknown>), ...chain };
      const repos = { "octo-org/widgets": {}, "octo-org/gears": {} };
      const service = { type: "comment-pattern", accounts: ["5150"], approve_pattern };
      const check = checkConfig({ ...base, repos, reviewers: { service }, defaults });
      assert.equal(check.ok, true, "existing configurations go on working");
      return check.warnings.filter(({ path }) => path === "reviewers.service.approve_pattern")
        .length;
    };
    for (const loose of ["No issues found", "^.*No issues", "^No issues|LGTM", "^Re.*found"]) {
      assert.equal(warned(loose), 1, loose);
      assert.equal(warned(loose, "advisory"), 0, loose);
    }
    for (const bound of [
      "^No issues found",
      "^(?:No issues|LGTM)\\b",
      "^\u2705 LGTM",
      "^\u{1F44D}",
    ]) {
      assert.equal(warned(bound), 0, bound);
    }
  });

  it("refuses a commit_pattern that could take any link for the reviewed commit", () => {
    const path = "reviewers.service.commit_pattern";
    const refused = (commit_pattern: string, message: RegExp): void => {
      const service = { type: "comment-pattern", accounts: ["5150"], commit_pattern };
      assertIssue(minimal({ reviewers: { service } }), path, message);
    };
    refused("Reviewed commit: [0-9a-f]{7,40}", /exactly one capture group/u);
    refused("(Reviewed) commit: ([0-9a-f]{7,40})", /exactly one capture group/u);
    refused("([0-9a-f]{7,40})", /without any words around it/u);
    refused("(?:commit)?\\s*([0-9a-f]{7,40})", /without any words around it/u);
    const anchored = /must match from the start of a line/u;
    refused("Reviewed commit: ([0-9a-f]{7,40})", anchored);
    refused("^Reviewed commit: ([0-9a-f]{7,40})|Reviewed commit:", anchored);
    refused("^.*Reviewed commit: ([0-9a-f]{7,40})", anchored);
    refused("^(?:.*)Reviewed commit: ([0-9a-f]{7,40})", anchored);
    refused("^[^x]*Reviewed commit: ([0-9a-f]{7,40})", anchored);
    refused("(", /valid regular expression/u);
    refused(`${"a".repeat(500)}([0-9a-f]+)`, /at most 500/u);
  });
});

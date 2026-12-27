import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { againstLine, openLine } from "../../src/cli/shadowWords.js";

describe("the words for the base branch of a pull request", () => {
  it("names the base and the open pull request that has to be merged first", () => {
    const base = { branch: "feature/parent", stackedOn: 7 };
    assert.equal(
      openLine({ condition: "base-branch", reason: "base-stacked", base }),
      "- it points at a branch Hail merges into (its base is now feature/parent, the branch of pull request #7, which has to be merged first) [base-branch: base-stacked]",
    );
  });

  it("says when no open pull request has the base, so that nobody waits", () => {
    const base = { branch: "old\u001b[31m", stackedOn: null };
    const line = againstLine({ condition: "base-branch", reason: "base-not-allowed", base });
    assert.ok(line.startsWith("- Hail does not merge into its base branch. (its base is now old"));
    assert.ok(line.endsWith("no branch of an open pull request) [base-branch: base-not-allowed]"));
    assert.ok(!line.includes("\u001b"), "nothing a terminal would act on");
  });

  it("says when a merge of the base left out a change", () => {
    const line = againstLine({
      condition: "lost-base-changes",
      reason: "base-changes-lost-0123456789ab",
    });
    assert.match(line, /left out a change of the base/u);
    assert.match(line, /\[lost-base-changes: base-changes-lost-0123456789ab\]/u);
  });
});

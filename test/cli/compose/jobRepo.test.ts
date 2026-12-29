import assert from "node:assert/strict";
import { test } from "node:test";

import { repoOfJob } from "../../../src/cli/compose/jobRepo.js";

test("the repository of a job: from its key, and for an issue from the payload of the same code host", () => {
  const of = (threadKey: string, payload = {}) => {
    const repo = repoOfJob({ threadKey, payload }, "main");
    return repo === null ? null : `${repo.slug} on ${repo.forgeId}`;
  };
  assert.equal(of("octo-org/widgets#7"), "octo-org/widgets on main");
  assert.equal(of("octo-org/widgets#7@other"), "octo-org/widgets on other");
  assert.equal(of("octo-org/widgets"), "octo-org/widgets on main");
  const issue = "issue:main@4711#12";
  assert.equal(of(issue, { repoKey: "octo-org/widgets" }), "octo-org/widgets on main");
  assert.equal(of(issue, { repoKey: "octo-org/widgets@other" }), null, "another code host");
  assert.equal(of(issue, { repoKey: 7 }), null);
  assert.equal(of(issue), null);
  assert.equal(of("something else"), null);
});

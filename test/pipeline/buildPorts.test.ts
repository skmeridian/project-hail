import assert from "node:assert/strict";
import { test } from "node:test";

import { FakeBuildCheckouts } from "../fakes/buildCheckouts.js";

test("build checkout fake records the complete request and can return its configured answer", async () => {
  const fake = new FakeBuildCheckouts();
  const request = {
    repo: { forgeId: "forge", id: "repo-id", slug: "octo-org/widgets" },
    threadKey: "issue-thread",
    baseSha: "a".repeat(40),
    defaultBranch: "main",
    issue: 17,
    round: 2,
    jobId: "job-1",
    planDigest: "b".repeat(64),
    signal: new AbortController().signal,
  };

  assert.equal(await fake.acquire(request), null);
  assert.deepEqual(fake.requests, [request]);
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { remoteRefusal } from "../../src/workspace/remoteRefusal.js";

const printed = (reason: string, end = "\n"): string =>
  [
    "To https://git.example.test/octo-org/widgets.git",
    ` ! [remote rejected] abc123 -> feature/one (${reason})`,
    "error: failed to push some refs",
  ].join(end);

test("knows the refusals that asking again cannot change, and nothing else", () => {
  const workflow =
    "refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission";
  const rows = [
    [workflow, "workflow-files"],
    ["protected branch hook declined", "branch-rules"],
    ["push declined due to repository rule violations", "branch-rules"],
    ["pre-receive hook declined", "branch-rules"],
    ["Internal Server Error", null],
    ["cannot lock ref 'refs/heads/feature/one'", null],
  ] as const;
  for (const [reason, expected] of rows) {
    assert.equal(remoteRefusal(printed(reason)), expected, reason);
    assert.equal(remoteRefusal(printed(reason, "\r\n")), expected, reason);
  }
  assert.equal(remoteRefusal(" ! [rejected] a -> b (fetch first)\n"), null);
  assert.equal(remoteRefusal(`remote: ${workflow}\nfatal: the remote end hung up`), null);
});

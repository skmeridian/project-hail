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
    // From memory: GitHub's documentation describes this block and does not quote the words.
    ["push declined due to email privacy restrictions", "email-address"],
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

test("knows a branch that waits in a merge queue by the text GitHub prints", () => {
  // Seen in real use, December 2026. The branch is invented.
  const seen = [
    "remote: error: GH006: Protected branch update failed for refs/heads/feature/one.",
    "remote:",
    "remote: - A pull request for this branch has been added to a merge queue. Branches that",
    "remote:   are queued for merging cannot be updated. To modify this branch, dequeue the",
    "remote:   associated pull request.",
    " ! [remote rejected]       HEAD -> feature/one (protected branch hook declined)",
    "",
  ];
  for (const end of ["\n", "\r\n"]) assert.equal(remoteRefusal(seen.join(end)), "merge-queue");
  // Wrapped at another place, and with only the second half of the text.
  const wrapped = [
    "remote: - A pull request for this branch has been",
    "remote:   added to a merge queue.",
    printed("protected branch hook declined"),
  ];
  assert.equal(remoteRefusal(wrapped.join("\n")), "merge-queue");
  const half = ["remote: Branches that are queued", "remote: for merging", ...wrapped.slice(2)];
  assert.equal(remoteRefusal(half.join("\n")), "merge-queue");
});

// These lines are written from memory and from write-ups, not from a page of GitHub's documentation.
test("tells a found secret and a merge queue from another rule, by the lines of the remote", () => {
  const rule = "push declined due to repository rule violations";
  const hook = "protected branch hook declined";
  const rows = [
    [
      "remote: error: GH013: Repository rule violations found for refs/heads/feature/one.",
      rule,
      "branch-rules",
    ],
    ["remote: - GITHUB PUSH PROTECTION", rule, "secret-found"],
    ["remote: - Push cannot contain secrets", rule, "secret-found"],
    ["remote:        path: docs/push protection.md:4", rule, "branch-rules"],
    // It stands before every refusal by a protected branch, so it proves no queue.
    [
      "remote: error: GH006: Protected branch update failed for refs/heads/feature/one.",
      hook,
      "branch-rules",
    ],
    ["remote: - Changes must be made through the merge queue", rule, "branch-rules"],
    ["remote: - Push cannot contain secrets", "Internal Server Error", null],
  ] as const;
  for (const [line, reason, expected] of rows) {
    assert.equal(remoteRefusal(`${line}\n${printed(reason)}`), expected, line);
    assert.equal(remoteRefusal(`${line}\r\n${printed(reason, "\r\n")}`), expected, line);
  }
});

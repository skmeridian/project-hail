import assert from "node:assert/strict";
import { it } from "node:test";

import { linesOf, nearestHunks, splitHunks } from "../../src/workspace/baseHunks.js";

const hunk = (from: number, count: number, word: string): string =>
  [`@@ -${String(from)},${String(count)} +1 @@`, `-old ${word}`, `+new ${word}`].join("\n");
const diff = (...hunks: readonly string[]): string => ["--- a/f", "+++ b/f", ...hunks].join("\n");

it("counts a very long line as several", () => {
  assert.equal(linesOf(""), 0);
  assert.equal(linesOf("a\nb"), 2);
  assert.equal(linesOf("x".repeat(1_000)), 5);
});

it("splits a diff at its hunks, with either line end, and takes one without hunks", () => {
  const found = splitHunks(`${diff(hunk(3, 4, "a"), "@@ -20 +21 @@\r\n-x")}\r\n`);
  assert.equal(found.header, "--- a/f\n+++ b/f");
  assert.deepEqual(
    found.hunks.map(({ from, to }) => [from, to]),
    [
      [3, 6],
      [20, 20],
    ],
  );
  assert.deepEqual(splitHunks("old mode 100644\nnew mode 100755\n").hunks, []);
});

it("shows the hunks nearest to the pull request's own, across files, and says what it left out", () => {
  const far = { path: "far.ts", own: splitHunks(diff(hunk(900, 1, "me"))) };
  const near = { path: "near.ts", own: splitHunks(diff(hunk(50, 5, "me"))) };
  const files = [
    { ...far, base: splitHunks(diff(hunk(1, 2, "distant"))) },
    {
      ...near,
      base: splitHunks(diff(hunk(1, 2, "top"), hunk(52, 2, "same"), hunk(60, 2, "next"))),
    },
  ];
  // Two lines of header and three for each hunk.
  const some = nearestHunks(files, 8);
  assert.deepEqual([...some.keys()], ["near.ts"]);
  assert.equal(some.get("near.ts")?.left, 1);
  assert.match(some.get("near.ts")?.text ?? "", /new same[\s\S]*new next/u);
  assert.doesNotMatch(some.get("near.ts")?.text ?? "", /new top/u);

  const all = nearestHunks(files, 100);
  assert.deepEqual(
    [...all.values()].map(({ left }) => left),
    [0, 0],
  );
  assert.equal(
    all.get("near.ts")?.text,
    diff(hunk(1, 2, "top"), hunk(52, 2, "same"), hunk(60, 2, "next")),
  );
  assert.equal(nearestHunks(files, 0).size, 0);
});

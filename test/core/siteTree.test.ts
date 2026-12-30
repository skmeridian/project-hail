import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseSiteTree } from "../../src/core/siteTree.js";

describe("the changes as they are stored", () => {
  it("distinguishes no row from a valid empty tree", () => {
    assert.deepEqual(parseSiteTree(null), { state: "none" });
    assert.deepEqual(parseSiteTree({ version: 1, revision: 2, changes: [] }), {
      state: "tree",
      tree: { revision: 2, changes: [] },
    });
  });

  it("refuses every malformed tree shape", () => {
    const bad: unknown[] = [
      { version: 1, revision: 1, changes: [], more: 1 },
      { version: 1, changes: [] },
      false,
      [],
      {},
      { version: 2, revision: 0, changes: [] },
      { version: 1, revision: -1, changes: [] },
      { version: 1, revision: 1.5, changes: [] },
      { version: 1, revision: 1, changes: {} },
      { version: 1, revision: 1, changes: [{}] },
      {
        version: 1,
        revision: 1,
        changes: [{ repo: null, path: "a", value: 1, by: "x", at: "bad", until: null }],
      },
      {
        version: 1,
        revision: 1,
        changes: [
          {
            repo: null,
            path: "a",
            value: 1,
            by: "x",
            at: "2026-01-01T00:00:00.000Z",
            until: "bad",
          },
        ],
      },
      {
        version: 1,
        revision: 1,
        changes: [{ repo: null, path: "a", by: "x", at: "2026-01-01T00:00:00.000Z", until: null }],
      },
    ];
    for (const value of bad)
      assert.deepEqual(parseSiteTree(value as never), { state: "unreadable" });
  });
});

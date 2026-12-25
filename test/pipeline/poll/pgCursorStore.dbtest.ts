import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { PgPollCursorStore } from "../../../src/pipeline/poll/index.js";
import type { RepoCursor } from "../../../src/pipeline/poll/index.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";

const cursor = (since: string): RepoCursor => ({
  version: 1,
  since,
  baselineAt: null,
  prs: {
    "7": {
      state: "open",
      headSha: "a".repeat(40),
      labels: ["bot"],
      textDigest: "invented",
      updatedAt: since,
      comments: { at: since, recent: { "1": since } },
      reviews: { at: null, recent: {} },
    },
  },
});
const FIRST = cursor("2026-01-01T00:00:00Z");
const SECOND = cursor("2026-01-02T00:00:00Z");

describe("PgPollCursorStore", () => {
  let scratch: TestDb;
  let store: PgPollCursorStore;
  before(async () => {
    scratch = await openTestDb();
    store = new PgPollCursorStore(scratch.db);
  });
  after(async () => {
    await scratch.close();
  });

  it("returns what was saved, per repository", async () => {
    assert.equal(await store.load("octo-org/widgets"), null);
    assert.ok(await store.save("octo-org/widgets", FIRST, null));
    assert.deepEqual(await store.load("octo-org/widgets"), { cursor: FIRST, revision: 1 });
    assert.equal(await store.load("octo-org/gadgets"), null);
  });

  it("refuses a write from a stale revision and a second first write", async () => {
    assert.equal(await store.save("octo-org/widgets", SECOND, null), false);
    assert.ok(await store.save("octo-org/widgets", SECOND, 1));
    assert.equal(await store.save("octo-org/widgets", FIRST, 1), false);
    assert.deepEqual(await store.load("octo-org/widgets"), { cursor: SECOND, revision: 2 });
  });

  it("lets exactly one of several concurrent writers win", async () => {
    const wins = await Promise.all(
      Array.from({ length: 8 }, () => store.save("octo-org/widgets", FIRST, 2)),
    );
    assert.equal(wins.filter(Boolean).length, 1);
  });

  it("reads a malformed row as a first pass that can be saved over", async () => {
    await scratch.db.query(
      `INSERT INTO poll_cursor (repo_key, cursor, revision) VALUES ('octo-org/broken', '{"version":9}', 4)`,
    );
    const stored = await store.load("octo-org/broken");
    assert.equal(stored?.cursor.since, null);
    assert.deepEqual(stored.cursor.prs, {});
    assert.ok(await store.save("octo-org/broken", FIRST, stored.revision));
  });
});

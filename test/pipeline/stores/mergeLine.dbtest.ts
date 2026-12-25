import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { unfenced } from "../../../src/core/ownershipFence.js";
import { PgThreadStore } from "../../../src/core/threads.js";
import type { LinePlace } from "../../../src/pipeline/ordering/mergeLine.js";
import { PgMergeLineStore } from "../../../src/pipeline/stores/mergeLine.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";

let testDb: TestDb;
const fence = unfenced("store tests without an owner");

before(async () => {
  testDb = await openTestDb();
});

after(async () => {
  await testDb.close();
});

beforeEach(async () => {
  await testDb.db.query("TRUNCATE thread, merge_line");
});

const store = (shadow = false): PgMergeLineStore =>
  new PgMergeLineStore(testDb.db, { isShadow: () => shadow, fence });
const key = (n: number, repo = "octo-org/widgets"): string => `${repo}#${String(n)}`;
const keys = ({ earlier }: LinePlace): string[] => earlier.map((entry) => entry.threadKey);

describe("PgMergeLineStore", () => {
  it("returns who was ready earlier for the same repository, base branch and mode", async () => {
    const line = store();
    assert.deepEqual(await line.join(key(3), "main", ["src/a.ts"]), { joined: true, earlier: [] });
    await line.join(key(1, "octo-org/gadgets"), "main", null);
    await line.join(key(2, "octo-org/widgets") + "@forge-b", "main", null);
    await line.join(key(4), "release", null);
    await store(true).join(key(5), "main", null);
    const [ahead, ...rest] = (await line.join(key(1), "main", null)).earlier;
    assert.equal(rest.length, 0);
    assert.equal(ahead?.threadKey, key(3));
    assert.deepEqual(ahead.paths, ["src/a.ts"]);
    assert.ok(ahead.readyForMs >= 0 && ahead.readyForMs < 60_000);
  });

  it("keeps a place when joining again, and gives a new one after leaving or a new base", async () => {
    const line = store();
    await line.join(key(1), "main", ["src/a.ts"]);
    await line.join(key(2), "main", null);
    assert.deepEqual(await line.join(key(1), "main", ["src/b.ts"]), {
      joined: false,
      earlier: [],
    });
    assert.deepEqual((await line.join(key(2), "main", null)).earlier[0]?.paths, ["src/b.ts"]);
    await line.leave(key(1));
    assert.deepEqual(keys(await line.join(key(1), "main", null)), [key(2)]);
    await line.join(key(2), "release", null);
    assert.deepEqual(keys(await line.join(key(2), "main", null)), [key(1)]);
  });

  it("gives racing joins one order: everyone sees all who came before", async () => {
    const line = store();
    const seen = await Promise.all(
      Array.from({ length: 20 }, (_, n) => line.join(key(n + 1), "main", null)),
    );
    assert.deepEqual(
      seen.map(({ earlier }) => earlier.length).sort((a, b) => a - b),
      Array.from({ length: 20 }, (_, n) => n),
    );
  });

  it("follows a renamed repository", async () => {
    const threads = new PgThreadStore(testDb.db, { fence });
    const old = key(1, "octo-org/gadgets");
    await threads.ensure(old, "octo-org/gadgets", 1, "repo-42");
    await store().join(old, "main", null);
    await threads.ensure(key(1), "octo-org/widgets", 1, "repo-42");
    assert.deepEqual(keys(await store().join(key(2), "main", null)), [key(1)]);
  });

  it("writes nothing when the fence refuses", async () => {
    const line = new PgMergeLineStore(testDb.db, {
      isShadow: () => false,
      fence: () => Promise.reject(new Error("stale lease")),
    });
    await assert.rejects(line.join(key(1), "main", null), /stale lease/u);
    const rows = await testDb.db.query("SELECT 1 FROM merge_line");
    assert.equal(rows.rowCount, 0);
  });
});

import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { unfenced } from "../../../src/core/ownershipFence.js";
import { PgThreadStore } from "../../../src/core/threads.js";
import { PgMergeLineStore } from "../../../src/pipeline/stores/index.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { mergeLineSuite } from "./mergeLineSuite.js";

describe("the merge line on Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE effect");
  });
  const fence = unfenced("store tests without an owner");
  mergeLineSuite(() => new PgMergeLineStore(scratch.db, { fence }));

  it("still knows who waits for it when the repository of the one in front was renamed", async () => {
    const threads = new PgThreadStore(scratch.db, { fence });
    const line = new PgMergeLineStore(scratch.db, { fence });
    const [old, other, now] = ["octo-org/old#1", "octo-org/old#2", "octo-org/new#1"] as const;
    await threads.ensure(old, "octo-org/old", 1, "repo-9");
    await line.join(old, { base: "main", head: "aaa", paths: null });
    await line.join(other, { base: "main", head: "bbb", paths: null });
    await line.wait(other, { threadKey: old, number: 1, shared: true, paths: null });
    await threads.ensure(now, "octo-org/new", 1, "repo-9");
    assert.equal(await line.leave(now), true, "its place moved with it");
    assert.deepEqual(await line.behind(now), [{ threadKey: other, head: "bbb" }]);
  });
});

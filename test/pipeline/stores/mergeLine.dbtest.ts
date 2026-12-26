import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { unfenced } from "../../../src/core/ownershipFence.js";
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

  it("puts a newcomer at the end although the clock stepped back", async () => {
    const line = new PgMergeLineStore(scratch.db, { fence });
    const [first, second, third] = [1, 2, 3].map((n) => `octo-org/widgets#${String(n)}`);
    assert.ok(first !== undefined && second !== undefined && third !== undefined);
    const at = { base: "main", head: "aaa", paths: null };
    await line.join(first, at);
    // The first one joined by a clock that was an hour ahead of the present one.
    await scratch.db.query(
      `UPDATE effect SET detail = detail || jsonb_build_object('since', (detail->>'since')::numeric + 3600)`,
    );
    const seen = async (key: string) =>
      (await line.join(key, at)).map(({ threadKey }) => threadKey);
    assert.deepEqual(await seen(second), [first]);
    assert.deepEqual(await seen(third), [first, second]);
    assert.deepEqual(await seen(first), []);
  });
});

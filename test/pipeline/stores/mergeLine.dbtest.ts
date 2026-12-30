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
    await scratch.db.query("TRUNCATE effect, thread CASCADE");
  });
  const fence = unfenced("store tests without an owner");
  mergeLineSuite(
    () => new PgMergeLineStore(scratch.db, { fence }),
    async (_line, threadKey, place) => {
      const [repo = "", number] = threadKey.split("#");
      await new PgThreadStore(scratch.db, { fence }).ensure(threadKey, repo, Number(number));
      await scratch.db.query(
        `UPDATE thread SET ordered_by = '1001', ordered_at = now(), order_position = NULLIF($2::int, 0),
           order_kind = CASE WHEN $2::int IS NULL THEN 'not-now' WHEN $2::int = 0 THEN 'next' ELSE 'position' END
         WHERE thread_key = $1`,
        [threadKey, place],
      );
    },
  );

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

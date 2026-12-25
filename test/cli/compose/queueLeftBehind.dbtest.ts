import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { warnLeftBehind } from "../../../src/cli/compose/queueLeftBehind.js";
import { parseConfig } from "../../../src/config/parse.js";
import { minimal } from "../../config/fixtures.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";
import { MemoryLogger } from "../../fakes/logger.js";

describe("entries left behind in a merge queue, against Postgres", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });

  it("reads the entries Hail still follows, and who serves the repository", async () => {
    const { db } = scratch;
    const requested = { mode: "queue", state: "requested" };
    for (const [pr, state, detail] of [
      [1, "confirmed", requested],
      [2, "confirmed", { ...requested, state: "merged" }],
      [3, "confirmed", { ...requested, mode: "direct" }],
      [4, "confirmed", { ...requested, shadow: true }],
      [5, "attempted", null],
    ] as const) {
      await db.query(
        "INSERT INTO effect (thread_key, kind, key, state, detail) VALUES ($1, 'merge', 'c1', $2, $3::jsonb)",
        [`octo-org/gone#${String(pr)}`, state, detail === null ? null : JSON.stringify(detail)],
      );
    }
    await db.query(
      "INSERT INTO thread (thread_key, repo, pr, repo_id) VALUES ('octo-org/gone#1', 'octo-org/gone', 1, '77')",
    );
    const warned = async (instance: string): Promise<unknown[]> => {
      const log = new MemoryLogger();
      await warnLeftBehind(db, parseConfig(minimal()), instance, log);
      return log.events.map(({ name, fields }) => [name, fields?.["repo"], fields?.["prs"]]);
    };
    const warning = [["merge.queue_left_behind.warn", "octo-org/gone", "1"]];
    assert.deepEqual(await warned("one"), warning);
    await db.query(
      `INSERT INTO repo_ownership (repo_id, instance_id, claimed_at, expires_at)
       VALUES ('https://forge.example#id:77', 'two', now(), now() + interval '1 hour')`,
    );
    assert.deepEqual(await warned("one"), [], "instance two serves it");
    assert.deepEqual(await warned("two"), warning, "its own old lease proves nothing");
  });
});

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { leftBehindWatch, warnLeftBehind } from "../../../src/cli/compose/queueLeftBehind.js";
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

  it("makes the looks due at once that follow the entries of a repository that goes", async () => {
    const { db } = scratch;
    const later = async (pr: number, waitsFor: string | null) => {
      const thread = `octo-org/widgets#${String(pr)}`;
      await db.query(
        `INSERT INTO job (kind, dedupe_key, thread_key, payload, available_at)
         VALUES ('run.merge', $1, $1, $2::jsonb, now() + interval '1 hour')`,
        [thread, JSON.stringify(waitsFor === null ? {} : { waitsFor })],
      );
    };
    await later(1, "merge-queue");
    await later(2, "merge-queue");
    await later(3, null);
    await db.query(
      `INSERT INTO effect (thread_key, kind, key, state, detail)
       SELECT 'octo-org/widgets#' || pr, 'merge', 'c1', 'confirmed',
              '{"mode": "queue", "state": "requested"}'::jsonb
       FROM unnest(ARRAY[1, 3]) AS pr`,
    );
    const log = new MemoryLogger();
    const watch = leftBehindWatch(db, "one", log);
    await watch(parseConfig(minimal()));
    const due = async () => {
      const sql = "SELECT thread_key FROM job WHERE available_at <= now() ORDER BY 1";
      return (await db.query<{ thread_key: string }>(sql)).rows.map((row) => row.thread_key);
    };
    assert.deepEqual(await due(), []);
    await watch(parseConfig(minimal({ repos: { "octo-org/widgets": { mode: "off" } } })));
    assert.deepEqual(await due(), ["octo-org/widgets#1"], "only looks at entries on record");
    const leaving = log.events.filter(({ name }) => name === "merge.queue_leaving");
    assert.deepEqual(
      leaving.map(({ fields }) => fields),
      [{ repo: "octo-org/widgets", prs: "1, 3" }],
    );
  });
});

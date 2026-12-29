import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";

import { issuePollRows } from "../../../src/pipeline/poll/issuePoll.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";

describe("issue poll row and last look query", () => {
  let scratch: TestDb;
  before(async () => {
    scratch = await openTestDb();
  });
  after(async () => {
    await scratch.close();
  });
  beforeEach(async () => {
    await scratch.db.query("TRUNCATE build_item, job, delivery CASCADE");
  });

  it("reads finished look time and an in-flight look by immutable issue key", async () => {
    for (const issue of [7, 8]) {
      await scratch.db.query(
        `INSERT INTO build_item (forge, repo_id, repo, issue, state, branch, marker)
         VALUES ('main', '4711', 'octo-org/widgets', $1, 'waiting', 'branch', 'marker')`,
        [issue],
      );
    }
    await scratch.db.query(
      `INSERT INTO job (kind, thread_key, dedupe_key, payload, state, finished_at)
       VALUES ('run.build-look', 'issue:main@4711#7', 'issue:main@4711#7:run.build-look', '{}', 'done', now())`,
    );
    await scratch.db.query(
      `INSERT INTO job (kind, thread_key, dedupe_key, payload, state)
       VALUES ('run.build-look', 'issue:main@4711#8', 'issue:main@4711#8:run.build-look', '{}', 'queued')`,
    );
    const rows = await issuePollRows(scratch.db, "main", "4711");
    assert.equal(rows[0]?.issue, 7);
    assert.equal(rows[0]?.state, "waiting");
    assert.ok(rows[0]?.lastLook instanceof Date);
    assert.equal(rows[0]?.active, false);
    assert.deepEqual(rows[1], {
      issue: 8,
      state: "waiting",
      lastLook: null,
      active: true,
    });
  });
});

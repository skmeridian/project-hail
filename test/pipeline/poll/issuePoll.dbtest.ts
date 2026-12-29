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

  it("reads when the last look began, by the immutable id, also for an issue without a row", async () => {
    const { db } = scratch;
    await db.query(
      `INSERT INTO build_item (forge, repo_id, repo, issue, state, branch, marker, parent_issue)
       VALUES ('main', '4711', 'octo-org/widgets', 7, 'waiting', 'b7', 'm7', NULL),
              ('main', '4711', 'octo-org/widgets', 8, 'waiting', 'b8', 'm8', 7),
              ('main', '12', 'octo-org/gadgets', 9, 'waiting', 'b9', 'm9', NULL)`,
    );
    const look = (issue: number, state: string, began: string | null) =>
      db.query(
        `INSERT INTO job (kind, thread_key, dedupe_key, payload, state, claimed_at, finished_at)
         VALUES ('run.build-look', $1, $1 || $2, '{}', $2, $3::timestamptz,
                 CASE WHEN $2 = 'queued' THEN NULL ELSE now() END)`,
        [`issue:main@4711#${String(issue)}`, state, began],
      );
    const began = "2026-03-01T12:00:00.000Z";
    await look(7, "done", began);
    // One that failed read nothing that counts.
    await look(7, "failed", "2026-03-01T13:00:00Z");
    await look(8, "queued", null);
    await look(11, "done", began);
    const none = { nextTryAt: null, lastFailed: null };
    const failed = { ...none, lastFailed: new Date("2026-03-01T13:00:00Z") };
    assert.deepEqual(await issuePollRows(db, "main", "4711", [7, 11, 12]), [
      {
        issue: 7,
        state: "waiting",
        parentIssue: null,
        lastLook: new Date(began),
        active: false,
        ...failed,
      },
      { issue: 8, state: "waiting", parentIssue: 7, lastLook: null, active: true, ...none },
      {
        issue: 11,
        state: null,
        parentIssue: null,
        lastLook: new Date(began),
        active: false,
        ...none,
      },
      { issue: 12, state: null, parentIssue: null, lastLook: null, active: false, ...none },
    ]);
  });
});

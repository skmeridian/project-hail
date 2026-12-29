import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { PgPlanAnswers } from "../../src/core/planAnswers.js";
import { openTestDb } from "./support/testDb.js";
import type { TestDb } from "./support/testDb.js";

describe("postgres plan answers", () => {
  let db: TestDb;
  before(async () => {
    db = await openTestDb();
  });
  after(async () => {
    await db.close();
  });

  it("keeps a paid answer by run id and removes it with its build item", async () => {
    await db.db.query(
      "INSERT INTO build_item (forge, repo_id, repo, issue, state) VALUES ('github', 'plan-answer-repo', 'octo-org/widgets', 71, 'waiting')",
    );
    const answers = new PgPlanAnswers(db.db);
    await answers.store({
      runId: "run-plan-71",
      nonce: "planner_test_nonce_1",
      raw: "answer text",
      repaired: false,
      forge: "github",
      repoId: "plan-answer-repo",
      issue: 71,
    });
    assert.deepEqual(await answers.get("run-plan-71"), {
      runId: "run-plan-71",
      nonce: "planner_test_nonce_1",
      raw: "answer text",
      repaired: false,
    });
    await assert.rejects(
      answers.store({
        runId: "too-large",
        nonce: "planner_test_nonce_1",
        raw: "x".repeat(1024 * 1024 + 1),
        repaired: false,
        forge: "github",
        repoId: "plan-answer-repo",
        issue: 71,
      }),
      RangeError,
    );
    await db.db.query(
      "DELETE FROM build_item WHERE forge = 'github' AND repo_id = 'plan-answer-repo' AND issue = 71",
    );
    assert.equal(await answers.get("run-plan-71"), null);
  });
});

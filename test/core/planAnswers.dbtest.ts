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
    const of = { forge: "github", repoId: "plan-answer-repo", issue: 71 };
    const again = { runId: "run-plan-71", nonce: "planner_test_nonce_2", raw: "a later answer" };
    await answers.store({ ...again, ...of, repaired: true });
    assert.deepEqual(await answers.get("run-plan-71"), { ...again, repaired: true });
    await assert.rejects(answers.store({ ...again, ...of, issue: 72, repaired: true }));
    await answers.store({ ...again, ...of, repaired: true, final: { kind: "plan" } });
    const late = { ...again, nonce: "planner_test_nonce_3", raw: "too late" };
    await assert.rejects(answers.store({ ...late, ...of, repaired: false }), /identity/u);
    assert.equal((await answers.get("run-plan-71"))?.raw, "a later answer");
    // Unless the ending cannot be read any more: then the new paid answer counts, without that ending.
    await answers.store({ ...late, ...of, repaired: false, replacesEnding: true });
    assert.deepEqual(await answers.get("run-plan-71"), { ...late, repaired: false });
    await db.db.query(
      "DELETE FROM build_item WHERE forge = 'github' AND repo_id = 'plan-answer-repo' AND issue = 71",
    );
    assert.equal(await answers.get("run-plan-71"), null);
  });
});

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { PgPlanAnswers } from "../../../src/core/planAnswers.js";
import { buildAnswerStore, buildRunId } from "../../../src/pipeline/stores/buildAnswers.js";
import { planRunId } from "../../../src/pipeline/handlers/planRun.js";
import { openTestDb } from "../../core/support/testDb.js";
import type { TestDb } from "../../core/support/testDb.js";

describe("postgres build answers", () => {
  let db: TestDb;
  before(async () => {
    db = await openTestDb();
    await db.db.query(
      "INSERT INTO build_item (forge, repo_id, repo, issue, state) VALUES ('github', 'build-answer-repo', 'octo-org/widgets', 81, 'waiting'), ('github', 'build-answer-repo', 'octo-org/widgets', 82, 'waiting')",
    );
  });
  after(async () => db.close());

  it("replaces an answer whole, reads its work id, and refuses another issue's row", async () => {
    const identity = {
      forge: "github",
      repoId: "build-answer-repo",
      issue: 81,
      round: 1,
      base: "b".repeat(40),
      planDigest: "plan-digest",
      attempt: 0,
    } as const;
    const runId = buildRunId(identity);
    assert.notEqual(
      runId,
      planRunId({
        forge: identity.forge,
        repoId: identity.repoId,
        issue: identity.issue,
        round: identity.round,
        base: identity.base,
        textDigest: identity.planDigest,
        answerId: null,
      }),
    );
    const answers = buildAnswerStore(new PgPlanAnswers(db.db), identity, runId);
    await answers.storeAnswer({
      raw: "first",
      nonce: "build_nonce_1",
      repaired: false,
      work: "work-1",
    });
    assert.deepEqual(await answers.stored(), {
      raw: "first",
      nonce: "build_nonce_1",
      repaired: false,
      work: "work-1",
    });
    await answers.storeAnswer({
      raw: "replacement",
      nonce: "build_nonce_2",
      repaired: true,
      work: null,
    });
    assert.deepEqual(await answers.stored(), {
      raw: "replacement",
      nonce: "build_nonce_2",
      repaired: true,
      work: null,
    });
    await assert.rejects(
      buildAnswerStore(new PgPlanAnswers(db.db), { ...identity, issue: 82 }, runId).storeAnswer({
        raw: "foreign",
        nonce: "build_nonce_3",
        repaired: false,
        work: null,
      }),
      /identity/u,
    );
  });
});

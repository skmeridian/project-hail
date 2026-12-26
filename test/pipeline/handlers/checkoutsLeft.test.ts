import assert from "node:assert/strict";
import { test } from "node:test";

import { CheckoutsLeftError } from "../../../src/core/types.js";
import { MAX_LEFT_CHECKOUTS } from "../../../src/pipeline/handlers/agentTurn.js";
import { TERMINAL_NOTICE_EFFECT } from "../../../src/pipeline/handlers/common.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { gateHandler } from "../../../src/pipeline/handlers/gate.js";
import { gateDepsOf } from "../../../src/pipeline/handlers/gateFacts.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { answer, THREAD, world } from "./support.js";
import type { World } from "./support.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

const review = (w: World) => createReviewHandler(w.deps)(w.context("run.internal-review"));
const fix = (w: World) => createFixHandler(w.deps)(w.context("run.fixer"));
const full = (): World => {
  const w = world();
  w.agent.leftCheckouts = MAX_LEFT_CHECKOUTS;
  w.agents.script(
    answer((request) => ({
      ...{ verdict: "pass", head: request.headSha, summary: "Read.", findings: [] },
    })),
  );
  return w;
};

test("no agent runs while three checkouts are left; one notice says why and what to do", async () => {
  const w = full();
  for (let look = 0; look < 3; look += 1) {
    await assert.rejects(review(w), (error: unknown) => {
      assert.ok(error instanceof CheckoutsLeftError);
      assert.equal(error.waitReason, "checkouts-left");
      assert.ok(error.retryAt !== undefined && error.retryAt > w.clock.now());
      return true;
    });
  }
  await w.verdicts.record({
    ...{ threadKey: THREAD, headSha: w.head(), source: "internal", verdict: "changes", cycle: 1 },
    detail: {
      ...verdictDetail(
        "Problems found.",
        [
          {
            id: "F1",
            severity: "MAJOR",
            title: "Off by one",
            body: "Fix it.",
            file: "src/widget.ts",
          },
        ],
        false,
      ),
      ...ON_MAIN,
    },
  });
  await assert.rejects(fix(w), CheckoutsLeftError);
  assert.deepEqual(w.runs.started, []);
  assert.equal(w.posted().length, 1, "a review and a fix share it");
  const [text = ""] = w.posted();
  assert.match(text, /no new agent run starts for it/u);
  assert.match(text, /3 checkouts of earlier runs are still on the machine/u);
  assert.match(text, /`gc\.failed`.*\n.*End those programs/u);
  assert.equal(await w.effects.get(THREAD, TERMINAL_NOTICE_EFFECT, w.head()), null);
});

test("the review runs by itself once the cleanup has removed one", async () => {
  const w = full();
  await assert.rejects(review(w), CheckoutsLeftError);
  w.agent.leftCheckouts = MAX_LEFT_CHECKOUTS - 1;
  assert.equal((await review(w)).reason, "review-pass");
});

test("the gate goes on and sends the pull request to its review", async () => {
  const w = full();
  const outcome = await gateHandler(gateDepsOf(w.deps))(w.context("run.merge"));
  assert.ok("followUps" in outcome);
  assert.deepEqual(w.posted(), []);
});

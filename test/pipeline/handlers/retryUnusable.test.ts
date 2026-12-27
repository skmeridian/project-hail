import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { FIX_STEP } from "../../../src/pipeline/handlers/fixPush.js";
import { REVIEW_STEP } from "../../../src/pipeline/handlers/review.js";
import { answer } from "./agentFakes.js";
import { MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";

/** One opted-in pull request that Hail has seen, and a trusted `bot:retry` on it. */
function scene() {
  const h = createStageHarness({ stages: { internal: "required", external: "off" } });
  const pr = h.addOptedInPr({
    files: [{ path: "src/widget.ts", patch: "@@ -1 +1 @@\n-a\n+b", status: "modified" }],
  });
  const threadKey = h.threadKey(pr.ref);
  /** Runs every review that is queued. */
  const reviews = async (): Promise<void> => {
    for (let ran = 0; ran < 6; ran += 1) {
      const queued = await h.store.list({ threadKey, states: ["queued"] });
      const next = queued.find(({ kind }) => kind === "run.internal-review");
      if (next === undefined) return;
      const { kind, dedupeKey, payload } = next;
      await h.run({ kind, threadKey, dedupeKey, payload });
    }
  };
  const retry = async (): Promise<void> => {
    h.clock.advance(60_000);
    const { id } = h.host.addComment({ kind: "pr", ...pr.ref }, MONA, "bot:retry");
    await h.run(h.jobFor("comment", pr.ref, { commentId: id }, id));
  };
  return { h, pr, threadKey, reviews, retry };
}

// The notice of a step without a usable answer says: comment `bot:retry`.
describe("a retry after a step that gave no usable answer", () => {
  it("has the review run again, instead of the same notice at once", async () => {
    const { h, pr, reviews, retry } = scene();
    const useless = () => ({ finalMessage: "no result block" });
    const pass = answer((request) => ({
      ...{ verdict: "pass", head: request.headSha, summary: "Read it.", findings: [] },
    }));
    // Two runs, each asked once more for its result block.
    h.agent.agents.script(useless, useless, useless, useless, pass);
    await h.run(h.jobFor("pr.labeled", pr.ref));
    await reviews();
    assert.equal(h.agent.agents.calls.length, 4, "one automatic retry, then a stop");
    await retry();
    await reviews();
    assert.equal(h.agent.agents.calls.length, 5, "a person asked, so it runs again");
  });

  it("gives the fixer another try as well, and leaves other commits alone", async () => {
    const { h, pr, threadKey, retry } = scene();
    await h.run(h.jobFor("pr.labeled", pr.ref));
    const other = "c".repeat(40);
    for (const step of [REVIEW_STEP, FIX_STEP]) {
      await h.agent.steps.spend({ threadKey, headSha: pr.headSha, step });
      await h.agent.steps.spend({ threadKey, headSha: other, step });
    }
    await retry();
    for (const step of [REVIEW_STEP, FIX_STEP]) {
      assert.equal(await h.agent.steps.read({ threadKey, headSha: pr.headSha, step }), 0);
      assert.equal(await h.agent.steps.read({ threadKey, headSha: other, step }), 1);
    }
  });
});

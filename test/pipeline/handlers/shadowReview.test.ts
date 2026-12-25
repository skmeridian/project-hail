// The internal review of a commit that a fix made in shadow mode and nobody received.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { JobKind } from "../../../src/core/types.js";
import { WriteModeChangedError } from "../../../src/forge/writeGuard.js";
import type { HandlerFactory } from "../../../src/pipeline/handlers/registry.js";
import { externalRefsAt } from "../../../src/pipeline/handlers/fixWork.js";
import { gateHandler } from "../../../src/pipeline/handlers/gate.js";
import type { GateDeps } from "../../../src/pipeline/handlers/gateFacts.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { reviewAtHead, UNPUSHED_SOURCE } from "../../../src/pipeline/handlers/reviewAtHead.js";
import { unpushedReviewJob } from "../../../src/pipeline/handlers/shadowLoop.js";
import { ROUND_STEPS } from "../../../src/pipeline/limits/roundSteps.js";
import { createStageHarness } from "./stageHarness.js";
import { answer, followUpKinds, notices, THREAD, world } from "./support.js";
import type { ScriptedStep, World } from "./support.js";

const COMMIT = "c".repeat(40);
const DIFF =
  "diff --git a/src/fixed.ts b/src/fixed.ts\n--- a/src/fixed.ts\n+++ b/src/fixed.ts\n@@ -1 +1 @@\n-old\n+repaired\n";

const verdict = (says: "pass" | "changes"): ScriptedStep =>
  answer((request) => ({
    ...{ verdict: says, head: request.headSha, summary: "Read it." },
    findings:
      says === "pass"
        ? []
        : [
            {
              id: "F1",
              severity: "MAJOR",
              title: "Still wrong",
              body: "See.",
              file: "src/fixed.ts",
            },
          ],
  }));

function shadowWorld(): World {
  const w = world();
  w.harness.mode = "shadow";
  w.unpushedCheckouts.commits.set(COMMIT, {
    files: [{ path: "src/fixed.ts", status: "modified" }],
    diff: DIFF,
  });
  return w;
}

function run(w: World, commit = COMMIT, remote = w.head()) {
  const { payload } = unpushedReviewJob(THREAD, remote, commit);
  return createReviewHandler(w.deps)(w.context("run.internal-review", payload));
}

test("the stored commit is reviewed from its own checkout and diff, and nothing is posted", async () => {
  const w = shadowWorld();
  const remote = w.head();
  w.agents.script(verdict("changes"));
  const outcome = await run(w);

  assert.equal(outcome.reason, "shadow-review-changes");
  const request = w.agents.calls[0]?.request;
  assert.equal(request?.cwd, "unpushed-checkout");
  assert.equal(request.headSha, COMMIT);
  assert.match(request.prompt, /\+repaired/u);
  assert.equal(w.host.callsTo("prs.diff").length, 0, "the pull request's own diff is not it");
  const [row] = w.verdicts.rows;
  assert.deepEqual(
    [row?.headSha, row?.source, row?.verdict, row?.detail["shadow"], row?.detail["builtOn"]],
    [COMMIT, UNPUSHED_SOURCE, "changes", true, remote],
  );
  assert.deepEqual(w.posted(), []);
  assert.deepEqual(w.effects.all(), [], "not even a held-back comment: nobody can see the commit");
  assert.deepEqual([w.unpushedCheckouts.released, w.checkouts.acquired.length], [1, 0]);

  // The round is spent at the commit; the size is asked about at the head on the code host.
  const spent = { threadKey: THREAD, headSha: COMMIT, step: ROUND_STEPS.review };
  assert.equal(await w.steps.read(spent), 1);
  assert.deepEqual(w.governor.questions, [
    { threadKey: THREAD, headSha: remote, step: "review", unpushedSha: COMMIT },
  ]);

  assert.equal((await run(w)).reason, "shadow-review-changes", "it goes on from the record");
  assert.equal(w.agents.calls.length, 1, "a repeated job runs no model");
});

test("a stored commit that is gone ends in one notice, and nothing else is reviewed", async () => {
  for (const commit of ["d".repeat(40), "not-a-commit"]) {
    const w = shadowWorld();
    const outcome = await run(w, commit);
    assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
    assert.equal(notices(outcome)[0]?.["reason"], "shadow-commit-gone");
    assert.equal(w.agents.calls.length, 0);
    assert.equal(w.checkouts.acquired.length, 0);
    assert.deepEqual(w.verdicts.rows, []);
  }
});

test("a commit is left behind when the head moves or the repository goes live, before or during the run", async () => {
  const moves: Record<string, (w: World) => void> = {
    moved: (w) => void w.host.pushHead(w.pr),
    live: (w) => {
      w.harness.mode = "live";
    },
  };
  for (const [name, move] of Object.entries(moves)) {
    for (const during of [false, true]) {
      const w = shadowWorld();
      const remote = w.head();
      w.agents.script((runner, request) => {
        move(w);
        return verdict("pass")(runner, request);
      });
      if (!during) move(w);
      if (during && name === "live") {
        // A job runs in one mode: it starts over, and the next try leaves the commit behind.
        await assert.rejects(run(w, COMMIT, remote), WriteModeChangedError);
      }
      const outcome = await run(w, COMMIT, remote);
      assert.equal(outcome.reason, "unpushed-left", `${name} ${String(during)}`);
      assert.deepEqual(outcome.followUps?.[0]?.payload, { headSha: w.head() });
      assert.deepEqual(w.verdicts.rows, []);
      assert.equal(w.agents.calls.length, during ? 1 : 0);
      assert.equal(w.unpushedCheckouts.released, during ? 1 : 0);
    }
  }
});

test("an unusable answer is asked for once more, about the same commit", async () => {
  const w = shadowWorld();
  const noBlock: ScriptedStep = () => ({ finalMessage: "Looks fine." });
  w.agents.script(noBlock, noBlock);
  const outcome = await run(w);
  assert.equal(outcome.reason, "review-unusable-retry");
  assert.deepEqual(outcome.followUps, [unpushedReviewJob(THREAD, w.head(), COMMIT)]);
});

test("the verdict counts for nothing when the same commit is later the head, in shadow mode or live", async () => {
  for (const mode of ["shadow", "live"] as const) {
    const w = shadowWorld();
    w.agents.script(verdict("pass"), verdict("pass"));
    assert.equal((await run(w)).reason, "shadow-loop-ended");
    w.host.pushHead(w.pr, COMMIT);
    w.harness.mode = mode;
    assert.equal(await reviewAtHead(w.verdicts, THREAD, COMMIT, mode === "shadow"), null);
    // The pull request itself is reviewed as if nothing had happened.
    const outcome = await createReviewHandler(w.deps)(w.context("run.internal-review"));
    assert.equal(outcome.reason, "review-pass");
    assert.equal(w.agents.calls.length, 2);
  }
});

test("the merge gate asks for a review at a head that only shadow mode has passed", async () => {
  for (const mode of ["shadow", "live"] as const) {
    const factories = (stage: () => GateDeps): Partial<Record<JobKind, HandlerFactory>> => ({
      "run.merge": () => (ctx) => gateHandler(stage())(ctx),
    });
    const h = createStageHarness(
      { stages: { internal: "required", external: "off" } },
      undefined,
      factories,
    );
    h.gateConfig = { ...h.gateConfig, internalReview: "required" };
    const pr = h.addOptedInPr();
    h.mode = mode;
    const record = (source: string): Promise<void> =>
      h.verdicts.record({
        ...{ threadKey: h.threadKey(pr.ref), headSha: pr.headSha, source },
        ...{ verdict: "pass", cycle: 1, detail: {} },
      });
    const gate = async (): Promise<unknown[]> => {
      const { queued } = await h.run(h.jobFor("run.merge", pr.ref, { headSha: pr.headSha }));
      return queued.map((job) => job.payload["reason"]);
    };
    await record(UNPUSHED_SOURCE);
    assert.deepEqual(await gate(), ["no-review-at-head"], mode);
    // The same row under the ordinary source is what the gate waits for.
    await record("internal");
    await h.store.supersedeQueued(h.threadKey(pr.ref), "test", [
      "run.merge",
      "run.internal-review",
    ]);
    assert.ok(!(await gate()).includes("no-review-at-head"), mode);
  }
});

test("the fixer never takes the verdict for an external reviewer's", () => {
  const findings = [{ source: "comment", id: "1" }];
  const row = {
    threadKey: THREAD,
    headSha: COMMIT,
    cycle: 1,
    detail: { findings },
    recordedAt: new Date(0),
  };
  const at = (source: string) =>
    externalRefsAt([{ ...row, source, verdict: "changes" as const }], COMMIT);
  assert.deepEqual(at(UNPUSHED_SOURCE), []);
  assert.equal(at("second-reader").length, 1);
});

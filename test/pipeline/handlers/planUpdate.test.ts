import assert from "node:assert/strict";
import { it } from "node:test";

import type { HandlerContext } from "../../../src/core/types.js";
import type { LoopQuestion } from "../../../src/pipeline/handlers/deps.js";
import { baseTipOf, isOutcome, scopeOf } from "../../../src/pipeline/handlers/common.js";
import type { HandlerFactory } from "../../../src/pipeline/handlers/registry.js";
import { planStep } from "../../../src/pipeline/handlers/route.js";
import { createHarness } from "./harness.js";
import type { HarnessOptions } from "./harness.js";

/** Plans an update for one pull request and returns what the governor was asked. */
async function asked(
  kind: "run.update-branch" | "run.resolve-conflict" | "run.internal-review",
  options: HarnessOptions,
) {
  const questions: LoopQuestion[] = [];
  const plan: HandlerFactory = (deps) => async (ctx: HandlerContext) => {
    const scope = await scopeOf(deps, ctx, "test.skipped");
    if (isOutcome(scope)) return scope;
    const pr = await scope.host.prs.get(scope.pr);
    const allowed = () => Promise.resolve();
    const tip = () => baseTipOf(scope, pr);
    await planStep(deps, ctx, ctx.job.threadKey, pr.headSha, kind, allowed, tip);
    return { kind: "done", summary: "planned" };
  };
  const harness = createHarness({ ...options, factories: { "pr.opened": plan } });
  harness.governor = (question) => {
    questions.push(question);
    return { action: "continue" };
  };
  const pr = harness.addOptedInPr();
  const { result } = await harness.run(harness.jobFor("pr.opened", pr.ref));
  assert.equal(result, "done");
  const tip = await harness.host.repo.branchHead(pr.ref.repo, pr.baseBranch);
  return { questions, tip };
}

it("asks about an update with the tip of the base branch, and about nothing else", async () => {
  const update = await asked("run.update-branch", {});
  assert.ok(update.tip !== null);
  assert.deepEqual(
    update.questions.map(({ step, baseSha, conflict }) => [step, baseSha, conflict]),
    [["update", update.tip, false]],
  );
  const resolve = await asked("run.resolve-conflict", {});
  assert.equal(resolve.questions[0]?.conflict, true);
  const review = await asked("run.internal-review", {});
  assert.deepEqual(
    review.questions.map((question) => "baseSha" in question),
    [false],
  );
});

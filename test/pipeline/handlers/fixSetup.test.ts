import assert from "node:assert/strict";
import { test } from "node:test";

import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import type { PreparedCheckout } from "../../../src/pipeline/handlers/fixPorts.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { RUN_LOOK_MS, stoppableStep } from "../../../src/pipeline/handlers/runWatch.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { answer, THREAD, world } from "./support.js";
import type { World } from "./support.js";

const COMMIT = "c".repeat(40);
const fixed = answer((request) => ({
  summary: "Fixed the loop bound.",
  startHead: request.headSha,
  commits: [COMMIT],
  dispositions: [
    { finding: "F1", kind: "fixed", sha: COMMIT, test: "test/a.test.ts", testName: "counts" },
  ],
  evidence: [],
  threadReplies: [],
}));

async function fix(setups: PreparedCheckout[], arrange: (w: World) => void = () => undefined) {
  const w = world({});
  await w.verdicts.record({
    ...{ threadKey: THREAD, headSha: w.head(), source: "internal", verdict: "changes", cycle: 1 },
    detail: {
      ...verdictDetail(
        "Problems found.",
        [{ id: "F1", severity: "MAJOR", title: "Off by one", body: "The loop stops early." }],
        false,
      ),
      ...ON_MAIN,
    },
  });
  w.fixCheckouts.setups.push(...setups);
  w.agents.script(fixed, fixed);
  arrange(w);
  const outcome = await stoppableStep(createFixHandler)(w.deps)(w.context("run.fixer"));
  return { w, outcome, prompts: w.agents.calls.map(({ request }) => request.prompt) };
}

test("the setup runs before the agent, once for a round and its correction", async () => {
  const seen: number[] = [];
  const { w, outcome, prompts } = await fix([], (made) => {
    made.fixCheckouts.checkRuns = [
      { kind: "failed", name: "unit-tests", output: "expected 2" },
      { kind: "passed" },
    ];
    made.fixCheckouts.duringSetup = () => {
      seen.push(made.agents.calls.length);
    };
  });
  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual([seen, prompts.length], [[0], 2]);
  assert.equal(w.fixCheckouts.acquired.length, 1);
  assert.doesNotMatch(prompts.join(""), /failedSetupCommand/u);
});

test("a failed setup is named to the agent, and the round goes on", async () => {
  const { outcome, prompts } = await fix([{ kind: "failed", command: 'install "all" – now' }]);
  assert.equal(outcome.reason, "fix-pushed");
  assert.match(prompts[0] ?? "", /^- failedSetupCommand: install all now$/mu);
});

test("a checkout the setup spoiled is given back, and the agent gets a new one", async () => {
  const { w, outcome, prompts } = await fix([{ kind: "unusable" }]);
  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual(
    [w.fixCheckouts.acquired.length, w.fixCheckouts.released, prompts.length],
    [2, 2, 1],
  );
});

test("consent that ends during the setup ends it, and no agent starts", async () => {
  const { w, outcome, prompts } = await fix([], (made) => {
    made.fixCheckouts.duringSetup = async () => {
      made.revokeConsent();
      await made.harness.store.enqueue(made.harness.jobFor("pr.unlabeled", made.pr));
      for (let looks = 0; looks < 3; looks += 1) {
        made.clock.advance(RUN_LOOK_MS);
        for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
      }
    };
  });
  assert.equal(outcome.reason, "no-consent");
  assert.deepEqual([prompts.length, w.fixCheckouts.released], [0, 1]);
  assert.deepEqual(w.posted(), []);
});

import assert from "node:assert/strict";
import { test } from "node:test";

import { RunnersPausedError } from "../../../src/core/types.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import type { CheckRun } from "../../../src/pipeline/handlers/fixPorts.js";
import { FIX_CLAIMS_EFFECT } from "../../../src/pipeline/handlers/fixClaims.js";
import { FIX_ANSWER_EFFECT } from "../../../src/pipeline/handlers/fixRecovery.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { ROUND_STEPS } from "../../../src/pipeline/limits/roundSteps.js";
import { THREAD, answer, followUpKinds, notices, world } from "./support.js";
import type { ScriptedStep, World, WorldOptions } from "./support.js";

const COMMIT = "c".repeat(40);
const FAILED: CheckRun = { kind: "failed", name: "unit-tests", output: "expected 2, got 3" };
const PASSED: CheckRun = { kind: "passed" };

const fixed: ScriptedStep = answer((request) => ({
  summary: "Fixed the loop bound.",
  startHead: request.headSha,
  commits: [COMMIT],
  dispositions: [
    { finding: "F1", kind: "fixed", sha: COMMIT, test: "test/a.test.ts", testName: "counts" },
  ],
  evidence: [],
  threadReplies: [],
}));

/** Runs the fixer on one finding, with scripted answers of the checks. */
async function fix(
  checkRuns: CheckRun[],
  options: WorldOptions = {},
  prepare: (w: World) => void = () => undefined,
  w: World = world(options),
) {
  await w.verdicts.record({
    ...{ threadKey: THREAD, headSha: w.head(), source: "internal", verdict: "changes", cycle: 1 },
    detail: verdictDetail(
      "Problems found.",
      [{ id: "F1", severity: "MAJOR", title: "Off by one", body: "The loop stops early." }],
      false,
    ),
  });
  w.fixCheckouts.checkRuns = checkRuns;
  w.agents.script(fixed, fixed, fixed, fixed);
  prepare(w);
  const outcome = await createFixHandler(w.deps)(w.context("run.fixer"));
  const pushes = w.fixCheckouts.calls.filter((call) => call.startsWith("push:"));
  return { w, outcome, pushes };
}

test("the checks run after the secret scan and before the push", async () => {
  const { w, outcome } = await fix([PASSED]);
  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual(w.fixCheckouts.calls, [
    ...["commitLeftovers", "pendingDiff", "runChecks", "push:send", "observeClaim"],
  ]);
  const [checked, sent] = w.fixCheckouts.commits;
  assert.equal(sent, checked, "the push names the commit that was checked");
  assert.match(sent ?? "", /^[0-9a-f]{40}$/u);
});

test("a failed check is not pushed; the fixer corrects it in the same checkout, as a counted round", async () => {
  const { w, outcome, pushes } = await fix([FAILED, PASSED]);
  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual(pushes, ["push:send"], "only the corrected commits");
  assert.equal(w.fixCheckouts.acquired.length, 1);
  assert.equal(w.agents.calls.length, 2);
  const [first, second] = w.agents.calls.map((call) => call.request.prompt);
  assert.doesNotMatch(first ?? "", /unit-tests/u);
  assert.match(second ?? "", /^#+ Failed check of your commits/mu);
  assert.match(second ?? "", /unit-tests[\s\S]*expected 2, got 3/u);
  assert.match(second ?? "", /Off by one/u, "it still has the findings to answer");
  assert.equal(w.budget.settled.length, 2);
});

test("a correction is recorded under its own number; the round whose check failed has no record", async () => {
  const w = world();
  const head = w.head();
  await fix([FAILED, PASSED], {}, undefined, w);
  assert.equal(await w.steps.read({ threadKey: THREAD, headSha: head, step: ROUND_STEPS.fix }), 2);
  assert.equal(await w.effects.get(THREAD, FIX_CLAIMS_EFFECT, head), null);
  const row = await w.effects.get(THREAD, FIX_CLAIMS_EFFECT, `${head}:2`);
  assert.equal((row?.detail?.["claims"] as unknown[] | undefined)?.length, 1);
});

test("a finding is not answered by a round whose check failed: a later job hands it over again", async () => {
  // An advisory finding is worth a round only until a round at this head answered it.
  const w = world({ stages: { internal: "advisory" }, advisoryFindings: "fix" });
  const head = w.head();
  let stop = true;
  w.harness.governor = () =>
    stop && w.agents.calls.length > 0
      ? { action: "stop", reason: "max-fix-rounds", detail: "1 of 1 rounds." }
      : { action: "continue" };
  await fix([FAILED], {}, undefined, w);
  assert.equal(w.head(), head);
  assert.equal(w.agents.calls.length, 1);

  // A person allowed more rounds.
  stop = false;
  w.fixCheckouts.checkRuns = [PASSED];
  const again = await createFixHandler(w.deps)(w.context("run.fixer"));
  assert.equal(again.reason, "fix-pushed");
  assert.equal(w.agents.calls.length, 2);
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
});

test("the round limit ends the corrections with one notice that names the check", async () => {
  const { w, outcome, pushes } = await fix([FAILED], {}, (w) => {
    w.harness.governor = (question) => {
      w.governor.questions.push(question);
      return w.agents.calls.length < 2
        ? { action: "continue" }
        : { action: "stop", reason: "max-fix-rounds", detail: "2 of 2 rounds." };
    };
  });
  assert.equal(w.governor.questions.length, 3, "asked before every round");
  assert.equal(w.agents.calls.length, 2);
  assert.deepEqual(pushes, []);
  const [notice, ...more] = notices(outcome);
  assert.deepEqual(more, []);
  assert.match(JSON.stringify(notice), /unit-tests.*2 of 2 rounds/u);
  assert.doesNotMatch(JSON.stringify(notice), /expected 2/u, "no output in public text");
  assert.ok(w.fixCheckouts.calls.includes("preserve"));
  assert.equal(w.fixCheckouts.released, 1);
});

test("a correction that no longer fits into the time limit goes back to the queue, still counted", async () => {
  const w = world();
  const head = w.head();
  const late = { ...w.deps, agentStep: { ...w.deps.agentStep, anotherFixRoundFits: () => false } };
  await assert.rejects(
    fix([FAILED], {}, undefined, { ...w, deps: late }),
    (error) => error instanceof RunnersPausedError && /time limit/u.test(error.message),
  );
  assert.equal(w.agents.calls.length, 1, "the round it was claimed for ran");
  assert.equal(await w.steps.read({ threadKey: THREAD, headSha: head, step: ROUND_STEPS.fix }), 1);
  assert.ok(w.fixCheckouts.calls.includes("preserve"));
  assert.equal(w.fixCheckouts.released, 1);
  assert.equal(w.budget.settled.length, 1);

  // The next worker has time: a new round, and the governor sees both.
  w.fixCheckouts.checkRuns = [PASSED];
  const next = await createFixHandler(w.deps)(w.context("run.fixer"));
  assert.equal(next.reason, "fix-pushed");
  assert.equal(await w.steps.read({ threadKey: THREAD, headSha: head, step: ROUND_STEPS.fix }), 2);
});

test("a loop that is over ends with its notice, also when no time is left", async () => {
  const w = world();
  w.harness.governor = () =>
    w.agents.calls.length < 1
      ? { action: "continue" }
      : { action: "stop", reason: "max-fix-rounds", detail: "1 of 1 rounds." };
  const late = { ...w.deps, agentStep: { ...w.deps.agentStep, anotherFixRoundFits: () => false } };
  const { outcome } = await fix([FAILED], {}, undefined, { ...w, deps: late });
  assert.match(JSON.stringify(notices(outcome)), /unit-tests.*1 of 1 rounds/u);
});

for (const why of ["not-started", "stopped", "setup-failed"] as const) {
  test(`checks that could not run (${why}) stop with one notice and are no failed fix`, async () => {
    const { w, outcome, pushes } = await fix([{ kind: "unknown", name: "install", why }]);
    assert.deepEqual(pushes, []);
    assert.equal(w.agents.calls.length, 1, "the fixer is not asked to repair the host");
    const [notice, ...more] = notices(outcome);
    assert.deepEqual(more, []);
    assert.match(
      JSON.stringify(notice),
      /fix-rejected.*checks-not-run.*install.*could not be checked/u,
    );
    assert.ok(w.fixCheckouts.calls.includes("preserve"));
  });
}

test("the answer is kept for a later job only when the checked commit is about to be pushed", async () => {
  const unknown: CheckRun = { kind: "unknown", name: "install", why: "stopped" };
  for (const [checks, kept] of [
    [PASSED, true],
    [unknown, false],
  ] as const) {
    const { w } = await fix([checks]);
    const [commit] = w.fixCheckouts.commits;
    assert.ok(commit !== undefined);
    assert.equal(await w.effects.has(THREAD, FIX_ANSWER_EFFECT, commit), kept, checks.kind);
  }
});

test("a head that moved while the checks ran is not pushed over", async () => {
  for (const checks of [PASSED, FAILED]) {
    const { w, outcome, pushes } = await fix([checks], {}, (w) => {
      w.fixCheckouts.duringChecks = () => {
        w.host.pushHead(w.pr, "d".repeat(40));
      };
    });
    assert.equal(outcome.kind, "superseded");
    assert.deepEqual(pushes, []);
    assert.equal(w.agents.calls.length, 1);
    assert.deepEqual(followUpKinds(outcome), ["run.internal-review"]);
  }
});

test("a repository that changes hands after the last checks: put back by name, before the queue and the push", async () => {
  let w: World | undefined;
  const run = fix([PASSED], {}, (made) => {
    w = made;
    const active = made.harness.holds.active.bind(made.harness.holds);
    made.harness.holds.active = (threadKey) => {
      // The last read before the push: everything else has been asked by now.
      if (made.fixCheckouts.calls.includes("runChecks")) made.harness.epoch += 1;
      return active(threadKey);
    };
  });
  await assert.rejects(run, /the repository's ownership changed during the job/u);
  assert.ok(w !== undefined);
  assert.deepEqual(w.fixCheckouts.calls.slice(-2), ["runChecks", "preserve"]);
  assert.deepEqual(w.posted(), []);
});

test("consent withdrawn while the checks ran stops the push and the next round", async () => {
  for (const checks of [PASSED, FAILED]) {
    const { w, outcome, pushes } = await fix([checks], {}, (w) => {
      w.fixCheckouts.duringChecks = () => {
        w.revokeConsent();
      };
    });
    assert.equal(outcome.reason, "no-consent");
    assert.deepEqual(pushes, []);
    assert.equal(w.agents.calls.length, 1);
  }
});

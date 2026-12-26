// The whole loop of shadow mode: fix, review of the stored commit, fix of that commit, until it ends.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { NewJob } from "../../../src/core/types.js";
import { RunnersPausedError } from "../../../src/core/types.js";
import type { OutcomeWithFollowUps } from "../../../src/core/followUps.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { answeredAt, FIX_CLAIMS_EFFECT } from "../../../src/pipeline/handlers/fixClaims.js";
import type { CheckRun } from "../../../src/pipeline/handlers/fixPorts.js";
import { agentStepDeps } from "../../../src/pipeline/handlers/ports.js";
import type { StepHandler } from "../../../src/pipeline/handlers/ports.js";
import { createReviewHandler } from "../../../src/pipeline/handlers/review.js";
import { DECLINE_SOURCE, UNPUSHED_SOURCE } from "../../../src/pipeline/handlers/reviewAtHead.js";
import {
  FIX_SHADOWED_EFFECT,
  SHADOW_FIX_SUMMARY_EFFECT,
  unpushedFixJob,
  unpushedReviewJob,
} from "../../../src/pipeline/handlers/shadowLoop.js";
import { DEFAULT_LOOP_LIMITS } from "../../../src/pipeline/limits/loopTypes.js";
import type { LoopLimitsConfig } from "../../../src/pipeline/limits/loopTypes.js";
import { measureChange } from "../../../src/pipeline/limits/measure.js";
import { ROUND_STEPS } from "../../../src/pipeline/limits/roundSteps.js";
import { storeGovernor } from "../../../src/pipeline/limits/storeGovernor.js";
import { MemoryConflictTries } from "../../fakes/memoryConflictTries.js";
import { MemoryLimitGrantLog } from "../../fakes/limitGrantLog.js";
import { answer, notices, THREAD, world } from "./support.js";
import type { ScriptedStep, World } from "./support.js";

const commit = (n: number): string => `c${String(n)}`.repeat(20);

/** A review that finds one problem, the same each time (a number in a title is not compared), or passes. */
let found = 0;
const review = (verdict: "pass" | "changes", category = "correctness"): ScriptedStep =>
  answer((request) => {
    found += 1;
    const where = { file: "src/widget.ts", line: 2, category };
    const finding = {
      id: "F1",
      severity: "MAJOR",
      title: `Problem ${String(found)}`,
      body: "See.",
    };
    return {
      ...{ verdict, head: request.headSha, summary: "Read it." },
      findings: verdict === "pass" ? [] : [{ ...finding, ...where }],
    };
  });
const fixes = (kind: "fixed" | "declined" | "deferred" = "fixed"): ScriptedStep =>
  answer((request) => ({
    ...{ summary: "Repaired.", startHead: request.headSha, commits: [], evidence: [] },
    threadReplies: [],
    dispositions: [
      kind === "fixed"
        ? { finding: "F1", kind, sha: "a".repeat(40) }
        : kind === "declined"
          ? { finding: "F1", kind, reason: "As told.", specRef: SPEC }
          : { finding: "F1", kind, note: "Needs a design.", tracking: "#12" },
    ],
  }));
const SPEC = "Spec: keep the loop bound as it is";

/** A shadow repository whose fixes become `commit(1)`, `commit(2)` and so on, all stored. */
async function shadowWorld(): Promise<World> {
  const w = world({ distinctFromFixer: "off" });
  w.harness.mode = "shadow";
  let made = 0;
  w.fixCheckouts.pushOutcome = () => {
    made += 1;
    const files = [{ path: "src/widget.ts", status: "modified" as const }];
    const diff = `diff --git a/src/widget.ts b/src/widget.ts\n@@ -1 +1 @@\n-old\n+round ${String(made)}\n`;
    w.unpushedCheckouts.commits.set(commit(made), { files, diff });
    return { kind: "pushed", head: commit(made), files: 1 };
  };
  await w.harness.optIns.open(THREAD, w.clock.now().toISOString());
  return w;
}

/** What the fixer said in the round that started from the commit `sha`. */
const summaryAt = async (w: World, sha: string): Promise<string> => {
  const row = await w.effects.get(THREAD, SHADOW_FIX_SUMMARY_EFFECT, sha);
  const text = row?.detail?.["text"];
  if (row !== null) assert.equal(row.detail?.["shadow"], true);
  return typeof text === "string" ? text : "";
};

/** Runs the jobs the handlers queue for each other, from the first review, until none of theirs is left. */
async function loop(w: World, limits?: LoopLimitsConfig) {
  const grants = new MemoryLimitGrantLog();
  const deps =
    limits === undefined
      ? w.deps
      : {
          ...w.deps,
          loopGovernor: storeGovernor({
            limitsFor: () => ({
              ...{ limits, blockingSeverities: ["BLOCKER", "MAJOR"] },
              stages: { internal: "required", external: "required" },
              checksConfigured: true,
            }),
            effects: w.effects,
            isShadow: () => w.harness.mode !== "live",
            ...{ verdicts: w.verdicts, steps: w.steps, optIns: w.harness.optIns, grants },
            conflicts: new MemoryConflictTries(),
            workLog: { spans: () => Promise.resolve([]) },
            measure: ({ headSha }) => {
              assert.equal(headSha, w.head(), "only the head on the code host is measured");
              const tree = { baseGeneratedPaths: [], manifestPaths: [], baseManifestPaths: [] };
              const files = [{ path: "src/a.ts", addedLines: 1, deletedLines: 0 }];
              return Promise.resolve({
                pr: measureChange(files, { lockfiles: [], excludedPaths: [] }, tree),
              });
            },
            ...{ clock: w.clock, log: w.log },
          }),
        };
  const handlers = { fix: createFixHandler(deps), review: createReviewHandler(deps) };
  const reasons: (string | undefined)[] = [];
  let last: OutcomeWithFollowUps | undefined;
  let next: Pick<NewJob, "kind" | "payload"> | undefined = {
    kind: "run.internal-review",
    payload: { headSha: w.head() },
  };
  while (next !== undefined) {
    assert.ok(reasons.length < 20, "the loop does not end");
    const payload = next.payload ?? {};
    const handler: StepHandler = next.kind === "run.fixer" ? handlers.fix : handlers.review;
    const ended: OutcomeWithFollowUps = await handler(w.context(next.kind, payload));
    last = ended;
    reasons.push(ended.reason);
    next = ended.followUps?.find((job) => /^run\.(?:fixer|internal-review)$/u.test(job.kind));
  }
  assert.ok(last);
  return { reasons, last };
}

/** The commits that were handed to the gate, from the jobs of the last step. */
const toGate = (last: OutcomeWithFollowUps) =>
  (last.followUps ?? []).filter(({ kind }) => kind === "run.merge").map(({ payload }) => payload);

test("the loop runs several rounds on stored commits and ends at the gate", async () => {
  const w = await shadowWorld();
  const remote = w.head();
  w.agents.script(review("changes"), fixes(), review("changes"), fixes(), review("pass"));
  const { reasons, last } = await loop(w);

  assert.deepEqual(reasons, [
    "review-changes",
    "fix-shadowed",
    "shadow-review-changes",
    "fix-shadowed",
    "shadow-to-gate",
  ]);
  assert.equal(last.followUps?.length, 1, "no external review is asked");
  assert.deepEqual(toGate(last), [{ headSha: remote, unpushedSha: commit(2) }]);
  const second = w.agents.calls[3]?.request;
  assert.equal(second?.headSha, commit(1), "the second fix starts from the first one");
  assert.match(second.prompt, /\+round 1/u);
  assert.deepEqual(
    w.verdicts.rows.map((row) => [row.headSha, row.source, row.verdict]),
    [
      [remote, "internal", "changes"],
      [commit(1), UNPUSHED_SOURCE, "changes"],
      [commit(2), UNPUSHED_SOURCE, "pass"],
    ],
  );
  assert.equal(w.head(), remote);
  assert.deepEqual(w.posted(), []);
  assert.ok(!w.fixCheckouts.calls.includes("push:send"));
  const spent = await w.steps.byHead(THREAD, ROUND_STEPS.fix);
  assert.deepEqual(spent, { [remote]: 1, [commit(1)]: 1 });
  // What the fixer said is kept for a person, also about the round nothing can be posted about.
  assert.match(await summaryAt(w, commit(1)), /What the host found:\n- /u);
  assert.equal(await summaryAt(w, remote), "", "the first round's is the held-back post itself");

  // Every job may come again: the loop goes on from what is recorded, without a model or a second line.
  const again = await createFixHandler(w.deps)(w.context("run.fixer", { headSha: remote }));
  assert.equal(again.reason, "already-shadowed");
  assert.deepEqual(again.followUps, [unpushedReviewJob(THREAD, remote, commit(1))]);
  for (const job of [unpushedReviewJob, unpushedFixJob]) {
    const { kind, payload } = job(THREAD, remote, commit(1));
    const handler = kind === "run.fixer" ? createFixHandler : createReviewHandler;
    const repeated = await handler(w.deps)(w.context(kind, payload));
    assert.equal(repeated.followUps?.length, 1);
  }
  const { payload } = unpushedReviewJob(THREAD, remote, commit(2));
  const end = await createReviewHandler(w.deps)(w.context("run.internal-review", payload));
  assert.equal(end.reason, "shadow-to-gate");
  assert.deepEqual(end.followUps, last.followUps);
  assert.equal(w.agents.calls.length, 5);
});

test("the limit on rounds and the no-progress rules end the loop as they would live, each in one notice", async () => {
  const { rounds, noProgress } = DEFAULT_LOOP_LIMITS;
  const two = { ...rounds, fix: { ...rounds.fix, perPr: { ...rounds.fix.perPr, max: 2 } } };
  const cases: [LoopLimitsConfig, RegExp, number][] = [
    [{ ...DEFAULT_LOOP_LIMITS, rounds: two }, /^limit-fix-max-rounds-per-pr$/u, 2],
    // Read from the answers to the finding, which shadow mode records apart from live ones.
    [DEFAULT_LOOP_LIMITS, /^no-progress-repeated-finding$/u, 3],
    [
      { ...DEFAULT_LOOP_LIMITS, noProgress: { ...noProgress, maxRepeatedFindings: 9 } },
      /^no-progress-findings-not-decreasing$/u,
      3,
    ],
  ];
  for (const [limits, reason, fixed] of cases) {
    const w = await shadowWorld();
    for (let i = 0; i < 8; i += 1) w.agents.script(review("changes"), fixes());
    const { last } = await loop(w, limits);
    assert.match(last.reason ?? "", reason);
    assert.equal(notices(last).length, 1);
    assert.equal(notices(last)[0]?.["headSha"], w.head(), "a person can see this head");
    assert.equal(
      w.agents.calls.filter(({ request }) => request.profile === "workspace-write").length,
      fixed,
    );
    assert.deepEqual(toGate(last), []);
  }
});

const PASSED: CheckRun = { kind: "passed" };
const FAILED: CheckRun = { kind: "failed", name: "unit-tests", output: "expected 2, got 3" };
const stored = (w: World) => w.fixCheckouts.calls.filter((call) => call === "keepCommit").length;

test("a failed check of a stored fix is corrected in the same round code, and only the corrected commit is stored", async () => {
  const w = await shadowWorld();
  const remote = w.head();
  w.fixCheckouts.checkRuns = [PASSED, FAILED, PASSED];
  w.agents.script(review("changes"), fixes(), review("changes"), fixes(), fixes(), review("pass"));
  const { reasons } = await loop(w, DEFAULT_LOOP_LIMITS);
  assert.deepEqual(reasons, [
    ...["review-changes", "fix-shadowed", "shadow-review-changes", "fix-shadowed"],
    "shadow-to-gate",
  ]);
  const [failed, corrected] = w.agents.calls.slice(3, 5).map(({ request }) => request);
  assert.doesNotMatch(failed?.prompt ?? "", /unit-tests/u);
  assert.match(corrected?.prompt ?? "", /unit-tests[\s\S]*expected 2, got 3/u);
  assert.equal(corrected?.headSha, commit(1));
  const spent = await w.steps.byHead(THREAD, ROUND_STEPS.fix);
  assert.deepEqual(spent, { [remote]: 1, [commit(1)]: 2 }, "counted where the round started");
  assert.equal(stored(w), 2, "one commit per finished round");
  const record = (key: string) => w.effects.get(THREAD, FIX_CLAIMS_EFFECT, key);
  assert.equal(await record(commit(1)), null, "nothing of the failed round was judged");
  const { claims, shadow } = (await record(`${commit(1)}:2`))?.detail ?? {};
  assert.deepEqual([(claims as unknown[] | undefined)?.length, shadow], [1, true]);
  assert.deepEqual(w.posted(), []);
});

test("checks that keep failing end the loop at the limit of the commit the round started from, and store nothing", async () => {
  for (const [checks, startsAt, kept] of [
    [[FAILED], "remote", 0],
    [[PASSED, FAILED], commit(1), 1],
  ] as const) {
    const w = await shadowWorld();
    const remote = w.head();
    w.fixCheckouts.checkRuns = [...checks];
    w.agents.script(review("changes"), fixes());
    if (kept === 1) w.agents.script(review("changes"));
    w.agents.script(fixes(), fixes(), fixes());
    const { last } = await loop(w, DEFAULT_LOOP_LIMITS);
    assert.equal(last.reason, "limit-fix-max-rounds-per-head");
    assert.equal(notices(last).length, 1);
    assert.match(JSON.stringify(notices(last)[0]), /unit-tests/u);
    assert.equal(notices(last)[0]?.["headSha"], remote, "a person can see this head");
    const start = startsAt === "remote" ? remote : startsAt;
    assert.equal((await w.steps.byHead(THREAD, ROUND_STEPS.fix))[start], 2);
    assert.equal(stored(w), kept);
    const scope = { host: w.deps.forges.get(w.pr.repo.forgeId), repo: w.pr.repo };
    assert.equal(await answeredAt(agentStepDeps(w.deps), scope, THREAD, start), false);
    assert.equal(w.fixCheckouts.calls.at(-1), "preserve");
    assert.deepEqual(w.posted(), []);
  }
});

test("a repository that goes live while a stored fix is checked sends nothing", async () => {
  const w = await shadowWorld();
  w.fixCheckouts.checkRuns = [PASSED, PASSED];
  let runs = 0;
  w.fixCheckouts.duringChecks = () => {
    runs += 1;
    if (runs === 2) w.harness.mode = "live";
  };
  w.agents.script(review("changes"), fixes(), review("changes"), fixes());
  await assert.rejects(loop(w), /more often than the test scripted/u, "then an ordinary review");
  assert.equal(stored(w), 1);
  assert.ok(!w.fixCheckouts.calls.includes("push:send"));
});

test("a budget that is spent ends the loop in one notice", async () => {
  const w = await shadowWorld();
  w.agents.script(review("changes"), fixes(), (runner, request) => {
    w.budget.refuse = true;
    return review("changes")(runner, request);
  });
  const { last } = await loop(w);
  assert.equal(notices(last).length, 1);
  assert.equal(w.agents.calls.length, 3);
  assert.equal(w.unpushedCheckouts.acquired.length, 2);
});

test("findings that need no commit end the loop without a pass", async () => {
  for (const kind of ["declined", "deferred"] as const) {
    const w = await shadowWorld();
    w.agent.instructions = { specLines: [SPEC] };
    w.agents.script(review("changes"), fixes(), review("changes"), (runner, request) => {
      w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head: commit(1) };
      return fixes(kind)(runner, request);
    });
    const { last } = await loop(w);
    assert.equal(last.reason, kind === "declined" ? "shadow-to-gate" : "findings-open");
    assert.equal(notices(last).length, kind === "declined" ? 0 : 1);
    const passes = w.verdicts.rows.filter((row) => row.verdict === "pass");
    assert.deepEqual(passes, []);
    assert.notEqual(await summaryAt(w, commit(1)), "");
    const accepted = await w.effects.has(THREAD, "shadow-accepted", commit(1));
    assert.equal(accepted, kind === "declined", "only a declined finding is settled");
    assert.ok(!w.verdicts.rows.some((row) => row.source === DECLINE_SOURCE));
  }
});

test("every round on a stored commit keeps its own judgement, apart from live rounds", async () => {
  const w = await shadowWorld();
  const deferred: ScriptedStep = (runner, request) => {
    w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head: commit(1) };
    return fixes("deferred")(runner, request);
  };
  w.agents.script(review("changes"), fixes(), review("changes"), deferred, deferred);
  assert.equal((await loop(w)).last.reason, "findings-open");
  const { kind, payload } = unpushedFixJob(THREAD, w.head(), commit(1));
  await createFixHandler(w.deps)(w.context(kind, payload));

  for (const key of [commit(1), `${commit(1)}:2`]) {
    const row = await w.effects.get(THREAD, "fix-claims", key);
    const [claim] = (row?.detail?.["claims"] ?? []) as { judged: unknown }[];
    assert.deepEqual([claim?.judged, row?.detail?.["shadow"]], ["deferred", true], key);
  }
  const scope = { host: w.deps.forges.get(w.pr.repo.forgeId), repo: w.pr.repo };
  const answered = () => answeredAt(agentStepDeps(w.deps), scope, THREAD, commit(1));
  assert.equal(await answered(), true);
  w.harness.mode = "live";
  assert.equal(await answered(), false);
});

test("a pause only a person can end is told about a stored commit too, at the head they can see", async () => {
  const w = await shadowWorld();
  const again = review("changes");
  w.agents.script(review("changes"), fixes(), (runner, request) => {
    const pause = { reason: "auth", until: null, nextProbeAt: null, detail: {} };
    void w.breakers.open({ scope: "runner", scopeId: "alpha", ...pause });
    return again(runner, request);
  });
  await assert.rejects(loop(w), RunnersPausedError);
  const told = w.log.events.filter(({ name }) => name === "notice.waiting");
  assert.deepEqual(
    told.map(({ fields }) => [fields?.["head"], fields?.["result"]]),
    [[w.head(), "shadowed"]],
  );
  assert.deepEqual(w.posted(), []);
});

test("a finding about size alone goes to a person", async () => {
  const w = await shadowWorld();
  w.agents.script(review("changes"), fixes(), review("changes", "size"));
  const { last } = await loop(w);
  assert.equal(notices(last)[0]?.["reason"], "size-limit");
});

test("a stored fix that the base has overtaken goes to a person too, and to no fixer", async () => {
  const w = await shadowWorld();
  const file = { path: "src/widget.ts", blob: null, diff: "+done on the base\n", partial: false };
  w.unpushedCheckouts.baseChanges = {
    ...{ mergeBase: "a".repeat(40), baseTip: "b".repeat(40), files: [file] },
  };
  w.agents.script(review("changes"), fixes(), review("changes", "superseded"));
  const { last } = await loop(w);
  assert.equal(notices(last)[0]?.["reason"], "change-superseded");
  assert.equal(w.agents.calls.length, 3);
});

test("a repository that goes live during a round sends nothing and is reviewed as it is", async () => {
  const w = await shadowWorld();
  const remote = w.head();
  w.agents.script(review("changes"), fixes(), review("changes"), (runner, request) => {
    w.harness.mode = "live";
    return fixes()(runner, request);
  });
  const deps = w.deps;
  const { last } = await loop({ ...w, deps }).catch((error: unknown) => {
    // The loop goes on with an ordinary review, for which no answer is scripted.
    assert.match(String(error), /more often than the test scripted/u);
    return { last: null };
  });
  assert.equal(last, null);
  assert.equal(w.head(), remote);
  assert.ok(!w.fixCheckouts.calls.includes("push:send"));
  assert.equal(w.agents.calls.at(-1)?.request.headSha, remote);
});

test("a stored commit that is gone when the fix starts: one notice, and no fix is repeated", async () => {
  const w = await shadowWorld();
  w.agents.script(review("changes"), fixes(), (runner, request) => {
    w.unpushedCheckouts.commits.clear();
    return review("changes")(runner, request);
  });
  const { last } = await loop(w);
  assert.deepEqual(
    notices(last).map((notice) => notice["reason"]),
    ["shadow-commit-gone"],
  );
  assert.equal(w.agents.calls.length, 3);
});

test("a fix with no usable answer is asked for once more, about the same commit", async () => {
  const w = await shadowWorld();
  const silent: ScriptedStep = () => ({ finalMessage: "Done." });
  w.agents.script(review("changes"), fixes(), review("changes"), silent, silent, fixes());
  w.agents.script(review("pass"));
  const { reasons } = await loop(w);
  assert.deepEqual(reasons.slice(3), ["fix-unusable-retry", "fix-shadowed", "shadow-to-gate"]);
  assert.equal(w.agents.calls[5]?.request.headSha, commit(1));
});

test("a review stage that is switched off meanwhile goes to the gate", async () => {
  const w = await shadowWorld();
  const { payload } = unpushedReviewJob(THREAD, w.head(), commit(1));
  w.harness.stages = { ...w.harness.stages, internal: "off" };
  const outcome = await createReviewHandler(w.deps)(w.context("run.internal-review", payload));
  assert.equal(outcome.reason, "shadow-to-gate");
  assert.deepEqual(toGate(outcome), [payload]);
});

test("a worker that dies while it records a round leaves no finished round without a commit", async () => {
  const w = await shadowWorld();
  w.agents.script(review("changes"), fixes());
  const confirm = w.effects.confirm.bind(w.effects);
  let writes = 0;
  w.effects.confirm = (...args) => {
    if (args[1] !== FIX_SHADOWED_EFFECT) return confirm(...args);
    writes += 1;
    return Promise.reject(new Error("the worker died"));
  };
  await assert.rejects(loop(w), /worker died/u);
  assert.equal(writes, 1);
  const row = await w.effects.get(THREAD, FIX_SHADOWED_EFFECT, w.head());
  assert.notEqual(row?.state, "confirmed", "the round is not marked as finished");
});

test("a finished round without a commit on record is undecided, with one notice", async () => {
  const w = await shadowWorld();
  const head = w.head();
  w.agents.script(review("changes"), fixes());
  await createReviewHandler(w.deps)(w.context("run.internal-review", { headSha: head }));
  await createFixHandler(w.deps)(w.context("run.fixer", { headSha: head }));
  // What a worker of the version before left behind when it died between its two writes.
  await w.effects.confirm(THREAD, FIX_SHADOWED_EFFECT, head, { shadow: true });
  const again = await createFixHandler(w.deps)(w.context("run.fixer", { headSha: head }));
  assert.equal(notices(again)[0]?.["reason"], "shadow-commit-gone");
  assert.equal(notices(again).length, 1);
  const row = await w.harness.shadowDecisions.read(THREAD, head);
  assert.equal(row?.outcome, "undecided");
  assert.deepEqual(row.because, [{ condition: "shadow-commit", reason: "commit-not-recorded" }]);
  assert.equal(w.agents.calls.length, 2, "no fix is repeated");
});

test("jobs about two commits do not replace each other, and one commit has one job of a kind", () => {
  const key = (n: number) => unpushedReviewJob(THREAD, "h1", commit(n)).dedupeKey;
  assert.notEqual(key(1), key(2));
  assert.equal(key(1), key(1));
  assert.notEqual(key(1), unpushedFixJob(THREAD, "h1", commit(1)).dedupeKey);
});

test("a hold placed after the first round stops the next one, with one notice", async () => {
  const w = await shadowWorld();
  w.agents.script(review("changes"), fixes(), async (runner, request) => {
    await w.harness.holds.place(THREAD, "comment:1", "held by command", {
      id: "u-mona",
      login: "mona",
    });
    return review("changes")(runner, request);
  });
  const { reasons, last } = await loop(w);
  assert.equal(reasons.at(-1), "hold");
  assert.equal(notices(last).length, 1);
  assert.equal(w.agents.calls.length, 3, "no agent ran for the held fix");
});

test("the agent that made a stored commit does not review it", async () => {
  const w = await shadowWorld();
  assert.ok(w.agent.settings);
  w.agent.settings = { ...w.agent.settings, distinctFromFixer: "require" };
  w.agents.script(review("changes"), fixes());
  const { last } = await loop(w);
  assert.equal(last.reason, "no-usable-runner");
});

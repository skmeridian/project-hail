// The two limits on what a fixer pushes, through the real fix handler and the real governor.
import assert from "node:assert/strict";
import { test } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { unpushedFixJob } from "../../../src/pipeline/handlers/shadowLoop.js";
import { UNPUSHED_SOURCE } from "../../../src/pipeline/handlers/reviewAtHead.js";
import { FIX_SIZE_EFFECT } from "../../../src/pipeline/limits/fixGrowth.js";
import { DEFAULT_LOOP_LIMITS } from "../../../src/pipeline/limits/loopTypes.js";
import type { LoopLimitsConfig } from "../../../src/pipeline/limits/loopTypes.js";
import { measureChange } from "../../../src/pipeline/limits/measure.js";
import { storeGovernor } from "../../../src/pipeline/limits/storeGovernor.js";
import { MemoryConflictTries } from "../../fakes/memoryConflictTries.js";
import { MemoryLimitGrantLog } from "../../fakes/limitGrantLog.js";
import { answer, notices, THREAD, world } from "./support.js";
import type { World, WorldOptions } from "./support.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

const { size: SIZE } = DEFAULT_LOOP_LIMITS;
const FLOOR = SIZE.fix.maxGrowth.floorLines;
const PER_ROUND = SIZE.fix.maxChangedLinesPerRound.max;
const F1 = { id: "F1", severity: "MAJOR", title: "Off by one", body: "Stops early." } as const;

const fixed = answer((request) => ({
  ...{ summary: "Repaired.", startHead: request.headSha, commits: [], evidence: [] },
  threadReplies: [],
  dispositions: [{ finding: "F1", kind: "fixed", sha: "a".repeat(40) }],
}));

/** The default limits, with room for a pull request of any size. */
const ROOMY: LoopLimitsConfig = {
  ...DEFAULT_LOOP_LIMITS,
  size: { ...SIZE, pr: { ...SIZE.pr, maxChangedLines: { max: 20_000, action: "stop" } } },
};

/** A pull request of `prLines` lines whose fixer rounds change as many lines as a test says. */
async function setup(
  prLines: number,
  limits: LoopLimitsConfig = ROOMY,
  options: WorldOptions = {},
) {
  const w = world(options);
  const grants = new MemoryLimitGrantLog();
  const asked: string[] = [];
  const state = { prLines, onCodeHost: false };
  await w.harness.optIns.open(THREAD, w.clock.now().toISOString());
  const loopGovernor = storeGovernor({
    limitsFor: () => ({
      ...{ limits, blockingSeverities: ["BLOCKER", "MAJOR"], checksConfigured: true },
      stages: { internal: "required", external: "off" },
    }),
    effects: w.effects,
    isShadow: () => w.harness.mode !== "live",
    isOnCodeHost: (_thread, commit) => {
      asked.push(commit);
      return Promise.resolve(state.onCodeHost);
    },
    ...{ verdicts: w.verdicts, steps: w.steps, optIns: w.harness.optIns, grants },
    conflicts: new MemoryConflictTries(),
    workLog: { spans: () => Promise.resolve([]) },
    measure: () => {
      const tree = { baseGeneratedPaths: [], manifestPaths: [], baseManifestPaths: [] };
      const files = [{ path: "src/a.ts", addedLines: state.prLines, deletedLines: 0 }];
      return Promise.resolve({
        pr: measureChange(files, { lockfiles: [], excludedPaths: [] }, tree),
      });
    },
    ...{ clock: w.clock, log: w.log },
  });
  const handler = createFixHandler({ ...w.deps, loopGovernor });
  /** A review asks for a change at the head, and the fixer answers with a commit of `lines` lines. */
  const fix = async (lines: number, whole = lines) => {
    await w.verdicts.record({
      ...{ threadKey: THREAD, headSha: w.head(), source: "internal", verdict: "changes", cycle: 1 },
      detail: { ...verdictDetail("Problems found.", [F1], false), ...ON_MAIN },
    });
    w.fixCheckouts.changedLines = lines;
    w.fixCheckouts.pullLines = whole;
    w.agents.script(fixed);
    return handler(w.context("run.fixer"));
  };
  let commits = 0;
  /** A person pushes a commit, which leaves the pull request at `size` lines. */
  const personPushes = (size: number): void => {
    commits += 1;
    state.prLines = size;
    w.host.pushHead(w.pr, `e${String(commits)}`.repeat(20));
  };
  const extend = (id: string): void => grants.add(THREAD, id, w.head(), w.clock.now());
  return { w, state, asked, handler, fix, personPushes, extend };
}

const withFix = (fix: Partial<LoopLimitsConfig["size"]["fix"]>): LoopLimitsConfig => ({
  ...DEFAULT_LOOP_LIMITS,
  size: { ...SIZE, fix: { ...SIZE.fix, ...fix } },
});
const sent = (w: World): number =>
  w.fixCheckouts.calls.filter((call) => call === "push:send").length;
const row = async (w: World, key: string) =>
  (await w.effects.get(THREAD, FIX_SIZE_EFFECT, key))?.detail?.["size"];

test("fixes stop once they have grown the pull request too far, and what people push does not count", async () => {
  const s = await setup(100);
  const start = s.w.head();
  assert.equal((await s.fix(FLOOR - 20)).reason, "fix-pushed");
  assert.deepEqual(await row(s.w, start), {
    ...{ commit: s.w.head(), lines: FLOOR - 20, before: 100, landed: true },
  });

  // Neither do their lines count, nor do they raise what a fixer may add.
  s.personPushes(900);
  assert.equal((await s.fix(15)).reason, "fix-pushed");
  s.personPushes(900);
  const stopped = await s.fix(10);
  assert.equal(stopped.reason, "limit-fix-max-growth");
  assert.equal(notices(stopped).length, 1);
  assert.match(JSON.stringify(notices(stopped)[0]), /all fixes[^"]*: 205 against a limit of 200/u);
  assert.equal(sent(s.w), 2);
  assert.equal(s.w.fixCheckouts.calls.at(-1), "preserve", "the work is kept");
});

test("a larger pull request leaves its fixes more room, by its size before the first one", async () => {
  const s = await setup(600);
  for (const lines of [250, 50]) {
    assert.equal((await s.fix(lines)).reason, "fix-pushed");
    s.personPushes(100);
  }
  assert.equal((await s.fix(1)).reason, "limit-fix-max-growth");
});

test("all fixes together have a ceiling, however large the pull request is", async () => {
  const { maxLines } = SIZE.fix.maxGrowth;
  const s = await setup(3 * maxLines);
  assert.equal((await s.fix(PER_ROUND)).reason, "fix-pushed");
  assert.equal((await s.fix(maxLines - PER_ROUND)).reason, "fix-pushed");
  assert.equal((await s.fix(1)).reason, "limit-fix-max-growth");
});

test("a fix that takes the pull request over its limit is refused before the push", async () => {
  const { max } = SIZE.pr.maxChangedLines;
  const s = await setup(max - 5, DEFAULT_LOOP_LIMITS);
  assert.equal(
    (await s.fix(20, max)).reason,
    "fix-pushed",
    "it is told 5, and what counts is the result",
  );
  const refused = await s.fix(6, max + 1);
  assert.equal(refused.reason, "limit-pr-max-changed-lines");
  assert.equal(notices(refused).length, 1);
  assert.match(
    JSON.stringify(notices(refused)[0]),
    /not pushed.*whole pull request with this fix: (\d+) against/u,
  );
  assert.equal(sent(s.w), 1);
  assert.equal(s.w.fixCheckouts.calls.at(-1), "preserve", "the work is kept");
  s.extend("9001");
  assert.equal((await s.fix(6, max + 1)).reason, "fix-pushed", "extended");
});

test("a limit on the whole pull request that only warns lets the fix through", async () => {
  const pr = { ...SIZE.pr, maxChangedLines: { max: 100, action: "warn" as const } };
  const s = await setup(90, { ...DEFAULT_LOOP_LIMITS, size: { ...SIZE, pr } });
  assert.equal((await s.fix(20, 110)).reason, "fix-pushed");
});

test("the commits of shadow mode are judged by the same rule", async () => {
  const s = await setup(100, DEFAULT_LOOP_LIMITS, { distinctFromFixer: "off" });
  const { w } = s;
  w.harness.mode = "shadow";
  const stored = "c1".repeat(20);
  w.fixCheckouts.pushOutcome = { kind: "pushed", head: stored, files: 1 };
  assert.equal((await s.fix(FLOOR - 20)).reason, "fix-shadowed");
  assert.deepEqual(await row(w, w.head()), {
    ...{ commit: stored, lines: FLOOR - 20, before: 100, landed: true },
  });
  w.unpushedCheckouts.commits.set(stored, { files: [], diff: "" });
  await w.verdicts.record({
    ...{
      threadKey: THREAD,
      headSha: stored,
      source: UNPUSHED_SOURCE,
      verdict: "changes",
      cycle: 1,
    },
    detail: { ...verdictDetail("Problems found.", [F1], false), shadow: true, ...ON_MAIN },
  });
  w.fixCheckouts.pushOutcome = { kind: "pushed", head: "c2".repeat(20), files: 1 };
  w.fixCheckouts.changedLines = 21;
  w.agents.script(fixed);
  const { kind, payload } = unpushedFixJob(THREAD, w.head(), stored);
  assert.equal((await s.handler(w.context(kind, payload))).reason, "limit-fix-max-growth");
  assert.equal(w.fixCheckouts.calls.filter((call) => call === "keepCommit").length, 1);

  // Live, nothing of that was pushed: the fixer starts with its whole allowance.
  w.harness.mode = "live";
  w.fixCheckouts.pushOutcome = { kind: "pushed", head: "", files: 1 };
  assert.equal((await s.fix(FLOOR)).reason, "fix-pushed");
});

test("the limit per round follows its action, and an extension raises it once", async () => {
  const roomy = { percent: 500, floorLines: 5000, maxLines: 5000, action: "stop" } as const;
  const lines = PER_ROUND + 1;
  for (const [action, reason] of [
    ["stop", "limit-fix-max-changed-lines-per-round"],
    ["park", "limit-fix-max-changed-lines-per-round"],
    ["warn", "fix-pushed"],
  ] as const) {
    const limits = withFix({
      maxGrowth: roomy,
      maxChangedLinesPerRound: { max: PER_ROUND, action },
    });
    const s = await setup(10, limits);
    const ended = await s.fix(lines);
    assert.equal(ended.reason, reason, action);
    assert.equal(sent(s.w), action === "warn" ? 1 : 0);
    if (action === "warn") {
      assert.ok(s.w.log.names().includes("limit.warned"));
      assert.equal(
        (await s.fix(5001)).reason,
        "limit-fix-max-changed-lines-per-round",
        "the ceiling",
      );
      continue;
    }
    assert.equal(notices(ended).length, 1);
    assert.match(JSON.stringify(notices(ended)[0]), /bot:extend/u);
    s.extend("9001");
    assert.equal((await s.fix(lines)).reason, "fix-pushed", "extended");
  }
});

test("an extension lets the fixes grow the pull request once more", async () => {
  const s = await setup(10);
  assert.equal((await s.fix(FLOOR - 1)).reason, "fix-pushed");
  assert.equal((await s.fix(2)).reason, "limit-fix-max-growth", "one line of room, and two made");
  s.extend("9001");
  assert.equal((await s.fix(2)).reason, "fix-pushed");
  assert.equal((await s.fix(FLOOR - 1)).reason, "fix-pushed", "it holds from then on");
  const runs = s.w.agents.calls.length;
  assert.equal((await s.fix(1)).reason, "limit-fix-max-growth");
  assert.equal(s.w.agents.calls.length, runs, "no room at all: no agent is started");
});

test("a round that was not pushed does not count", async () => {
  const s = await setup(10);
  s.w.fixCheckouts.pushOutcome = {
    ...{ kind: "refused", violations: [{ rule: "protected-path", action: "refuse" }] },
  };
  assert.equal((await s.fix(FLOOR)).reason, "push-refused");
  s.w.fixCheckouts.pushOutcome = { kind: "pushed", head: "", files: 1 };
  s.personPushes(10);
  assert.equal((await s.fix(FLOOR)).reason, "fix-pushed");
  assert.deepEqual(s.asked, []);
});

test("a push without an answer counts only when its commit is found, and is looked up once", async () => {
  for (const arrived of [false, true]) {
    const s = await setup(10);
    const start = s.w.head();
    s.state.onCodeHost = arrived;
    s.w.fixCheckouts.pushOutcome = { kind: "unknown" };
    await assert.rejects(s.fix(FLOOR), TransientError);
    const { commit } = (await row(s.w, start)) as { commit: string };
    s.w.fixCheckouts.pushOutcome = { kind: "pushed", head: "", files: 1 };
    s.personPushes(10);
    const next = await s.fix(10);
    assert.equal(next.reason, arrived ? "limit-fix-max-growth" : "fix-pushed");
    if (!arrived) assert.equal((await s.fix(10)).reason, "fix-pushed");
    assert.deepEqual(s.asked, [commit]);
  }
});

test("a round whose size is lost leaves the fixes only the floor, and says so", async () => {
  const s = await setup(900);
  const start = s.w.head();
  assert.equal((await s.fix(150)).reason, "fix-pushed");
  assert.equal(await s.w.effects.clearHead(THREAD, FIX_SIZE_EFFECT, start), 0, "a retry keeps it");
  await s.w.effects.confirm(THREAD, FIX_SIZE_EFFECT, start, {});
  assert.equal((await s.fix(FLOOR)).reason, "fix-pushed");
  const stopped = await s.fix(1);
  assert.equal(stopped.reason, "limit-fix-max-growth");
  assert.match(JSON.stringify(notices(stopped)[0]), /before the first fix is not known/u);
  assert.ok(s.w.log.names().includes("limit.unknown-growth"));
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import type { JsonObject, VerdictRecord } from "../../../src/core/types.js";
import { FIX_ROUND_STEP } from "../../../src/pipeline/limits/loopFacts.js";
import { DEFAULT_LOOP_LIMITS } from "../../../src/pipeline/limits/loopTypes.js";
import type { LoopStep } from "../../../src/pipeline/limits/loopTypes.js";
import { measureChange } from "../../../src/pipeline/limits/measure.js";
import { storeGovernor } from "../../../src/pipeline/limits/storeGovernor.js";
import type { StoreGovernorDeps } from "../../../src/pipeline/limits/storeGovernor.js";
import type { SizeFacts } from "../../../src/pipeline/limits/sizeTypes.js";
import type { FindingFingerprint } from "../../../src/pipeline/types.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryOptInStore } from "../../fakes/handlerStores.js";
import { MemoryLimitGrantLog } from "../../fakes/limitGrantLog.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemorySteps, MemoryVerdictLog } from "../handlers/agentFakes.js";

const THREAD = "octo-org/widgets#7";
const START = new Date("2026-03-01T00:00:00Z");
const MAX = DEFAULT_LOOP_LIMITS.rounds;

const print = (name: string, source: "internal" | "external" = "internal"): FindingFingerprint => ({
  source,
  path: `src/${name}.ts`,
  line: 3,
  titleHash: name,
});
const found = (...names: string[]): JsonObject => ({
  findings: names.map((name) => ({ severity: "MAJOR", fingerprint: { ...print(name) } })),
});

async function setup(over: Partial<StoreGovernorDeps> = {}) {
  const clock = new FakeClock(START);
  const verdicts = new MemoryVerdictLog(() => clock.now());
  const steps = new MemorySteps();
  const optIns = new MemoryOptInStore();
  const grants = new MemoryLimitGrantLog();
  const log = new MemoryLogger();
  await optIns.open(THREAD, START.toISOString());
  const ask = storeGovernor({
    limitsFor: () => ({
      limits: DEFAULT_LOOP_LIMITS,
      blockingSeverities: ["BLOCKER", "MAJOR"],
      stages: { internal: "required", external: "off" },
    }),
    verdicts,
    steps,
    optIns,
    grants,
    fixClaims: () => Promise.resolve({}),
    measure: () => Promise.resolve(sized(1)),
    clock,
    log,
    ...over,
  });
  const review = (headSha: string, detail: JsonObject = {}, rest: Partial<VerdictRecord> = {}) =>
    verdicts.record({
      threadKey: THREAD,
      headSha,
      source: "internal",
      verdict: "changes",
      cycle: 0,
      detail,
      ...rest,
    });
  const fix = (headSha: string) =>
    steps.spend({ threadKey: THREAD, headSha, step: FIX_ROUND_STEP });
  const may = async (step: LoopStep, headSha: string): Promise<string> => {
    const answer = await ask({ threadKey: THREAD, headSha, step });
    return answer.action === "continue" ? "continue" : `${answer.action} ${answer.reason}`;
  };
  return { clock, optIns, grants, log, ask, review, fix, may };
}

describe("storeGovernor", () => {
  it("counts review rounds from the verdict log, at the head and for the pull request", async () => {
    const s = await setup();
    await s.review("h1", {}, { verdict: "pass" });
    assert.equal(await s.may("review", "h1"), "continue");
    await s.review("h1", {}, { verdict: "pass" });
    assert.equal(await s.may("review", "h1"), "stop limit-review-max-rounds-per-head");
    assert.equal(await s.may("review", "h2"), "continue");
    for (const head of ["h2", "h3", "h4", "h5"]) await s.review(head, {}, { verdict: "pass" });
    assert.equal(await s.may("review", "h6"), "stop limit-review-max-rounds-per-pr");
  });

  it("does not count a carried verdict or an accepted decline", async () => {
    const s = await setup();
    for (let i = 0; i < 9; i += 1) {
      await s.review("h1", {}, { verdict: "pass", carriedFrom: "h0" });
      await s.review("h1", {}, { verdict: "pass", source: "decline" });
    }
    assert.equal(await s.may("review", "h1"), "continue");
    assert.equal(await s.may("external", "h1"), "continue");
  });

  it("counts fix rounds from the step budget, whatever the head", async () => {
    const s = await setup();
    for (let i = 1; i < MAX.fix.perPr.max; i += 1) await s.fix(`h${i}`);
    assert.equal(await s.may("fix", "h9"), "continue");
    await s.fix("h8");
    assert.equal(await s.may("fix", "h9"), "stop limit-fix-max-rounds-per-pr");
  });

  it("counts one external round when several reviewers answer it", async () => {
    const s = await setup();
    const answers = async (): Promise<void> => {
      await s.review("h1", {}, { source: "second-opinion", verdict: "pass" });
      await s.review("h1", {}, { source: "third-opinion", verdict: "pass" });
    };
    await answers();
    await answers();
    assert.equal(await s.may("external", "h1"), "continue");
    await answers();
    assert.equal(await s.may("external", "h1"), "stop limit-external-max-rounds-per-head");
  });

  it("parks a loop whose findings do not decrease, ignoring findings that do not block", async () => {
    const s = await setup();
    const minor = { findings: [{ severity: "MINOR", fingerprint: { ...print("m") } }] };
    for (const head of ["h1", "h2", "h3", "h4"]) await s.review(head, minor);
    assert.equal(await s.may("fix", "h4"), "continue");
    const t = await setup();
    for (const name of ["a", "b", "c", "d"]) await t.review(`h-${name}`, found(name));
    assert.equal(await t.may("fix", "h-d"), "park no-progress-findings-not-decreasing");
  });

  it("sees a finding come back when the fixer's claims are read", async () => {
    const claims = { h1: [print("a")], h2: [print("a")] };
    const s = await setup({ fixClaims: () => Promise.resolve(claims) });
    for (const head of ["h1", "h2", "h3"]) await s.review(head, found("a"));
    assert.equal(await s.may("fix", "h3"), "park no-progress-repeated-finding");
  });

  it("measures time from the recorded opt-in", async () => {
    const s = await setup();
    s.clock.advance(DEFAULT_LOOP_LIMITS.maxElapsedMs.max + 1);
    assert.equal(await s.may("review", "h1"), "park limit-max-elapsed");
  });

  it("refuses to answer for a change nobody could measure, and stops one that is too large", async () => {
    const totals = { changedLines: null, files: null };
    const unmeasured = { unmeasured: "checkout-unreadable", totals } as const;
    const s = await setup({ measure: () => Promise.resolve(unmeasured) });
    s.grants.add(THREAD, "c1", "h1", START);
    await assert.rejects(s.may("review", "h1"), TransientError);
    assert.equal(s.grants.rows[0]?.use, null);
    const t = await setup({ measure: () => Promise.resolve(sized(1501)) });
    assert.equal(await t.may("review", "h1"), "stop limit-pr-max-changed-lines");
  });

  it("fails closed: an unreadable store or a missing opt-in answers nothing", async () => {
    const broken = await setup({
      steps: { byHead: () => Promise.reject(new TransientError("store unavailable")) },
    });
    await assert.rejects(broken.may("review", "h1"), TransientError);
    const s = await setup();
    await s.optIns.close(THREAD);
    await assert.rejects(s.may("review", "h1"), TransientError);
  });

  describe("extensions", () => {
    const full = async (over: Partial<StoreGovernorDeps> = {}) => {
      const s = await setup(over);
      for (let i = 0; i < MAX.fix.perHead.max; i += 1) await s.fix("h1");
      return s;
    };

    it("a grant goes to the limit that stops the loop, buys one round and is spent once", async () => {
      const s = await full();
      assert.equal(await s.may("fix", "h1"), "stop limit-fix-max-rounds-per-head");
      s.grants.add(THREAD, "c1", "h1", START);
      assert.equal(await s.may("fix", "h1"), "continue");
      assert.equal(s.grants.rows[0]?.use?.limit, "fix.max_rounds_per_head");
      assert.equal(s.grants.rows[0]?.use?.amount, 1);
      // The router and the handler both ask about one round.
      assert.equal(await s.may("fix", "h1"), "continue");
      await s.fix("h1");
      assert.equal(await s.may("fix", "h1"), "stop limit-fix-max-rounds-per-head");
    });

    it("an extended fix can still be reviewed: one command buys both rounds", async () => {
      const s = await setup();
      const pass = { verdict: "pass" } as const;
      for (let i = 1; i <= MAX.review.perPr.max; i += 1) await s.review(`h${i}`, {}, pass);
      for (let i = 1; i <= MAX.fix.perPr.max; i += 1) await s.fix(`h${i}`);
      assert.match(await s.may("fix", "h6"), /^stop/u);
      s.grants.add(THREAD, "c1", "h6", START);
      assert.equal(await s.may("fix", "h6"), "continue");
      await s.fix("h6");
      assert.equal(await s.may("review", "h7"), "continue");
      await s.review("h7", {}, pass);
      assert.match(await s.may("fix", "h7"), /^stop/u);
      // The same holds when only the review round is missing.
      const t = await setup();
      for (let i = 1; i <= MAX.review.perPr.max; i += 1) await t.review(`h${i}`, {}, pass);
      assert.equal(await t.may("fix", "h6"), "stop limit-review-max-rounds-per-pr");
      t.grants.add(THREAD, "c1", "h6", START);
      assert.equal(await t.may("fix", "h6"), "continue");
      assert.equal(t.grants.rows[0]?.use?.limit, "fix.max_rounds_per_pr");
      assert.equal(await t.may("review", "h7"), "continue");
    });

    it("a grant that is not enough, expired or given at another head stays unspent", async () => {
      const s = await full();
      await s.fix("h1");
      s.grants.add(THREAD, "c1", "h1", START);
      assert.match(await s.may("fix", "h1"), /^stop/u);
      const t = await full();
      t.grants.add(THREAD, "c1", "h0", START);
      t.grants.add(THREAD, "c2", "h1", new Date(0));
      assert.match(await t.may("fix", "h1"), /^stop/u);
      for (const row of [...s.grants.rows, ...t.grants.rows]) assert.equal(row.use, null);
    });

    it("a size extension adds the configured limit once more, for every later head", async () => {
      const s = await setup({ measure: () => Promise.resolve(sized(2900)) });
      s.grants.add(THREAD, "c1", "h1", START);
      assert.equal(await s.may("review", "h1"), "continue");
      assert.equal(s.grants.rows[0]?.use?.amount, 1500);
      assert.equal(await s.may("review", "h2"), "continue");
    });

    it("an extension of a loop that does not converge lasts until the next review", async () => {
      const s = await setup();
      for (const name of ["a", "b", "c", "d"]) await s.review(`h-${name}`, found(name));
      s.grants.add(THREAD, "c1", "h-d", START);
      assert.equal(await s.may("fix", "h-d"), "continue");
      await s.fix("h-d");
      assert.equal(await s.may("review", "h-e"), "continue");
      await s.review("h-e", found("e"));
      assert.match(await s.may("fix", "h-e"), /^park no-progress/u);
    });

    it("does not continue on a grant another job spent first", async () => {
      const s = await full();
      s.grants.add(THREAD, "c1", "h1", START);
      s.grants.use = () => Promise.resolve(false);
      await assert.rejects(s.may("fix", "h1"), TransientError);
    });
  });
});

function sized(lines: number): SizeFacts {
  const files = [{ path: "src/a.ts", addedLines: lines, deletedLines: 0 }];
  const tree = { baseGeneratedPaths: [], manifestPaths: [], baseManifestPaths: [] };
  return { pr: measureChange(files, { lockfiles: [], excludedPaths: [] }, tree) };
}

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { TransientError } from "../../../src/core/types.js";
import type { JsonObject, VerdictRecord } from "../../../src/core/types.js";
import { DEFAULT_LOOP_LIMITS } from "../../../src/pipeline/limits/loopTypes.js";
import type { LoopStep } from "../../../src/pipeline/limits/loopTypes.js";
import { measureChange } from "../../../src/pipeline/limits/measure.js";
import {
  CLEAN_UPDATE_STEP,
  ROUND_STEPS,
  UNANSWERED_STEP,
} from "../../../src/pipeline/limits/roundSteps.js";
import { storeGovernor } from "../../../src/pipeline/limits/storeGovernor.js";
import type { StoreGovernorDeps } from "../../../src/pipeline/limits/storeGovernor.js";
import { NOT_MEASURED_YET } from "../../../src/pipeline/limits/sizeTypes.js";
import type { SizeFacts } from "../../../src/pipeline/limits/sizeTypes.js";
import type { FindingFingerprint } from "../../../src/pipeline/types.js";
import { MemoryConflictTries } from "../../fakes/memoryConflictTries.js";
import { FakeClock } from "../../fakes/clock.js";
import { MemoryOptInStore } from "../../fakes/handlerStores.js";
import { MemoryEffectLedger } from "../../fakes/memoryEffectLedger.js";
import { MemoryLimitGrantLog } from "../../fakes/limitGrantLog.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemorySteps, MemoryVerdictLog } from "../handlers/agentFakes.js";
import { createHarness } from "../handlers/harness.js";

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
  const effects = new MemoryEffectLedger(clock);
  const conflicts = new MemoryConflictTries();
  const optIns = new MemoryOptInStore();
  const grants = new MemoryLimitGrantLog();
  const log = new MemoryLogger();
  await optIns.open(THREAD, START.toISOString());
  const ask = storeGovernor({
    limitsFor: () => ({
      limits: DEFAULT_LOOP_LIMITS,
      blockingSeverities: ["BLOCKER", "MAJOR"],
      stages: { internal: "required", external: "off" },
      checksConfigured: true,
    }),
    verdicts,
    steps,
    effects,
    isShadow: () => false,
    conflicts,
    optIns,
    workLog: { spans: () => Promise.resolve([{ from: START, to: null }]) },
    grants,
    measure: () => Promise.resolve(sized(1)),
    clock,
    log,
    ...over,
  });
  const spend = (step: keyof typeof ROUND_STEPS, headSha: string) =>
    steps.spend({ threadKey: THREAD, headSha, step: ROUND_STEPS[step] });
  /** What the host records for an update with no conflict and no model call, at the head it made. */
  const cleanUpdate = (made: string) =>
    steps.spend({ threadKey: THREAD, headSha: made, step: CLEAN_UPDATE_STEP });
  /** What the review handler leaves behind: the round, then the verdict. */
  const review = async (
    headSha: string,
    detail: JsonObject = {},
    rest: Partial<VerdictRecord> = {},
  ) => {
    await spend("review", headSha);
    return verdicts.record({
      threadKey: THREAD,
      headSha,
      source: "internal",
      verdict: "changes",
      cycle: 0,
      detail,
      ...rest,
    });
  };
  /** What the fix handler leaves behind: the round, and the head it pushed when it pushed one. */
  const fix = async (headSha: string, pushed?: string) => {
    await spend("fix", headSha);
    if (pushed !== undefined) {
      await effects.record(THREAD, "fix-push", pushed, { startHead: headSha, files: 1 });
    }
  };
  /** What the fix handler records about finding `a` when a round is finished: the host's judgement of the claim. */
  const answered = (headSha: string, judged: string, claimed: string | null = "fixed") =>
    effects.record(THREAD, "fix-claims", headSha, {
      claims: [{ fingerprint: { ...print("a") }, claimed, judged }],
    });
  const may = async (step: LoopStep, headSha: string): Promise<string> => {
    const base = step === "update" ? { conflict: false } : {};
    const answer = await ask({ threadKey: THREAD, headSha, step, ...base });
    return answer.action === "continue" ? "continue" : `${answer.action} ${answer.reason}`;
  };
  return {
    conflicts,
    clock,
    steps,
    effects,
    answered,
    cleanUpdate,
    optIns,
    grants,
    log,
    verdicts,
    ask,
    spend,
    review,
    fix,
    may,
  };
}

describe("storeGovernor", () => {
  it("counts every step from its rows in the step ledger, at the head and for the pull request", async () => {
    for (const step of ["review", "fix", "external"] as const) {
      const s = await setup();
      const { perHead, perPr } = MAX[step];
      for (let i = 1; i < perHead.max; i += 1) await s.spend(step, "h1");
      assert.equal(await s.may(step, "h1"), "continue");
      await s.spend(step, "h1");
      assert.equal(await s.may(step, "h1"), `stop limit-${step}-max-rounds-per-head`);
      assert.equal(await s.may(step, "h2"), "continue");
      for (let i = perHead.max; i < perPr.max; i += 1) await s.spend(step, `g${String(i)}`);
      assert.equal(await s.may(step, "h2"), `park limit-${step}-max-rounds-per-pr`);
    }
  });

  describe("rounds whose commit the host could not check", () => {
    const mark = (s: Awaited<ReturnType<typeof setup>>, key: string, detail: JsonObject = {}) =>
      s.effects.record(THREAD, "fix-size", key, {
        ...{ size: null, unjudged: "infrastructure" },
        ...detail,
      });
    const STOP = "stop limit-fix-max-rounds-per-head";

    it("do not count at the commit, at most two of them", async () => {
      const s = await setup();
      for (const key of ["h1", "h1:2"]) {
        await s.fix("h1");
        await mark(s, key);
      }
      assert.equal(await s.may("fix", "h1"), "continue");
      const [event] = s.log.events.filter(({ name }) => name === "limit.rounds-forgiven");
      assert.deepEqual(event?.fields, { threadKey: THREAD, head: "h1", count: 2 });
      for (let i = 0; i < MAX.fix.perHead.max; i += 1) {
        await s.fix("h1");
        await mark(s, `h1:${i + 3}`);
      }
      assert.equal(await s.may("fix", "h1"), STOP, "a host that stays broken buys no more");
    });

    it("count for the pull request", async () => {
      const s = await setup();
      for (let i = 0; i < MAX.fix.perPr.max; i += 1) {
        await s.fix(`g${i}`);
        await mark(s, `g${i}`);
      }
      assert.match(await s.may("fix", "h1"), /limit-fix-max-rounds-per-pr$/u);
    });

    it("only the mark of the host is one, in the mode it was made in", async () => {
      const s = await setup();
      for (let i = 0; i < MAX.fix.perHead.max; i += 1) await s.fix("h1");
      assert.equal(await s.may("fix", "h1"), STOP, "no row");
      await mark(s, "h1", { unjudged: "other" });
      assert.equal(await s.may("fix", "h1"), STOP, "another value");
      await mark(s, "h2");
      assert.equal(await s.may("fix", "h1"), STOP, "another commit");
      await mark(s, "h1", { shadow: true });
      assert.equal(await s.may("fix", "h1"), STOP, "a round of shadow mode");
    });
  });

  it("a branch that is updated and reviewed again and again stops, with no fix round spent", async () => {
    const s = await setup();
    const { max } = MAX.update.perPr;
    let updates = 0;
    // Every update makes a new head, which is reviewed, passes, and is behind its base once more.
    while ((await s.may("update", `h${updates}`)) === "continue") {
      updates += 1;
      await s.cleanUpdate(`h${updates}`);
      if ((await s.may("review", `h${updates}`)) !== "continue") break;
      await s.review(`h${updates}`, {}, { verdict: "pass" });
      assert.ok(updates <= max, "the loop did not end");
    }
    assert.equal(updates, max);
    assert.equal(await s.may("update", `h${updates}`), "park limit-update-max-rounds-per-pr");
  });

  it("plans a conflict resolution without the files, and starts none", async () => {
    const s = await setup();
    const update = { threadKey: THREAD, headSha: "h1", step: "update" } as const;
    const question = { ...update, conflict: true } as const;
    const planned = await s.ask({ ...question, planning: true });
    assert.deepEqual(planned, { action: "continue" }, "nothing that allows an attempt");
    // What is about to start a model must say on which files; leaving it out is a mistake, not a pass.
    for (const silent of [question, { ...question, conflictFiles: [] }, update]) {
      await assert.rejects(s.ask(silent), /name the conflicting files/u);
    }
    const named = await s.ask({ ...question, conflictFiles: [{ path: "a.ts" }] });
    const conflictTry = { ordinal: 1, extension: null };
    assert.deepEqual(named, { action: "continue", conflictTry });
  });

  it("clean updates by the host spend nothing while they lead to no new review", async () => {
    const s = await setup();
    await s.review("h0", {}, { verdict: "pass" });
    for (let i = 1; i <= MAX.update.perPr.max * 3; i += 1) await s.cleanUpdate(`h${i}`);
    assert.equal(await s.may("update", "h99"), "continue");
  });

  it("two pull requests that conflict again after every merge each stop on their own", async () => {
    const s = await setup();
    for (let i = 0; i < MAX.update.perPr.max; i += 1) {
      const merge = { threadKey: THREAD, headSha: `h${i}`, baseSha: `b${i}` };
      const conflictTry = { ordinal: i + 1, extension: null };
      await s.conflicts.started({ ...merge, files: [{ path: `f${i}` }], conflictTry });
    }
    assert.match(await s.may("update", "h9"), /^park/u);
    const other = {
      threadKey: "octo-org/widgets#8",
      headSha: "h1",
      step: "update",
      conflict: false,
    } as const;
    await s.optIns.open(other.threadKey, START.toISOString());
    assert.equal((await s.ask(other)).action, "continue");
  });

  it("requests without a verdict park the pull request, however many commits they are spread over", async () => {
    const s = await setup();
    const { max } = DEFAULT_LOOP_LIMITS.unanswered.perPr;
    for (let i = 0; i < max; i += 1) {
      assert.equal(await s.may("external", `h${i}`), "continue");
      await s.steps.spend({ threadKey: THREAD, headSha: `h${i}`, step: UNANSWERED_STEP });
    }
    const parked = "park limit-external-max-unanswered-per-pr";
    assert.equal(await s.may("external", "new"), parked);
    s.grants.add(THREAD, "c1", "new", START);
    assert.equal(await s.may("external", "new"), "continue");
    await s.steps.spend({ threadKey: THREAD, headSha: "new", step: UNANSWERED_STEP });
    assert.equal(await s.may("external", "new"), parked, "one command buys one request");
  });

  it("counts the requests to external reviewers that ended without a verdict", async () => {
    const s = await setup();
    const { max } = DEFAULT_LOOP_LIMITS.unanswered.perHead;
    const spend = () => s.steps.spend({ threadKey: THREAD, headSha: "h1", step: UNANSWERED_STEP });
    for (let i = 0; i < max; i += 1) {
      assert.equal(await s.may("external", "h1"), "continue");
      await spend();
    }
    assert.equal(await s.may("external", "h1"), "stop limit-external-max-unanswered-per-head");
    assert.equal(await s.may("external", "h2"), "continue");
  });

  it("a verdict alone is not a round: nothing is counted from the verdict log", async () => {
    const s = await setup();
    const row = {
      threadKey: THREAD,
      headSha: "h1",
      cycle: 0,
      detail: {},
      verdict: "pass",
    } as const;
    for (let i = 0; i < 9; i += 1) {
      await s.verdicts.record({ ...row, source: "internal" });
      await s.verdicts.record({ ...row, source: "second-opinion" });
    }
    assert.equal(await s.may("review", "h1"), "continue");
    assert.equal(await s.may("external", "h1"), "continue");
  });

  it("parks a loop whose findings do not decrease, and a pass is no minor round", async () => {
    const s = await setup();
    const minor = { findings: [{ severity: "MINOR", fingerprint: { ...print("m") } }] };
    for (const head of ["h1", "h2"]) await s.review(head, minor);
    await s.review("h3", {}, { verdict: "pass" });
    await s.review("h4", minor);
    assert.equal(await s.may("fix", "h4"), "continue");
    const t = await setup();
    for (const name of ["a", "b", "c", "d"]) await t.review(`h-${name}`, found(name));
    assert.equal(await t.may("fix", "h-d"), "park no-progress-findings-not-decreasing");
  });

  it("counts a round on a commit of shadow mode at that commit, and its review as the internal one", async () => {
    const asked: string[] = [];
    const s = await setup({
      measure: ({ headSha }) => {
        asked.push(headSha);
        return Promise.resolve(sized(1));
      },
    });
    for (let i = 0; i < MAX.review.perHead.max; i += 1) await s.spend("review", "c1");
    const at = { threadKey: THREAD, headSha: "h1", step: "review" as const };
    assert.equal((await s.ask(at)).action, "continue");
    assert.equal((await s.ask({ ...at, unpushedSha: "c1" })).action, "stop");
    assert.deepEqual(asked, ["h1", "h1"], "only the head on the code host can be measured");

    const u = await setup();
    for (let i = 0; i < DEFAULT_LOOP_LIMITS.unanswered.perHead.max; i += 1) {
      await u.steps.spend({ threadKey: THREAD, headSha: "c1", step: UNANSWERED_STEP });
    }
    const external = { threadKey: THREAD, headSha: "h1", step: "external" as const };
    assert.equal((await u.ask(external)).action, "continue");
    assert.equal((await u.ask({ ...external, unpushedSha: "c1" })).action, "stop");

    const t = await setup();
    await t.review("h1", found("a"));
    for (const name of ["b", "c", "d"]) {
      await t.review(`c-${name}`, found(name), { source: "internal-unpushed" });
    }
    assert.equal(await t.may("fix", "c-d"), "park no-progress-findings-not-decreasing");
  });

  /** Finding `a` at four heads, with a fix round after each of the first three; what the governor says then. */
  const comesBack = async (
    s: Awaited<ReturnType<typeof setup>>,
    judged: string,
    claimed: string | null = "fixed",
  ): Promise<string> => {
    for (const head of ["h1", "h2", "h3"]) {
      await s.review(head, found("a"));
      await s.fix(head);
      await s.answered(head, judged, claimed);
    }
    await s.review("h4", found("a"));
    return s.may("fix", "h4");
  };

  for (const [judged, claimed] of [
    ["verified", "fixed"],
    ["accepted", "declined"],
    ["refuted", "fixed"],
    ["rejected", "declined"],
    ["deferred", "deferred"],
    ["left-open", "no-change"],
    ["unanswered", null],
    ["unproven", "fixed"],
  ] as const) {
    it(`parks when a finding comes back after three rounds that left it ${judged}`, async () => {
      const s = await setup();
      assert.equal(await comesBack(s, judged, claimed), "park no-progress-repeated-finding");
    });
  }

  it("reads what the host judged and never what the agent claimed", async () => {
    // The host could not test the claims, and the checks exist: a fault that passes, not an attempt.
    // It stops for another reason: the findings do not go down.
    const s = await setup();
    const stalled = "park no-progress-findings-not-decreasing";
    assert.equal(await comesBack(s, "infra-error"), stalled);
    const unknown = await setup();
    assert.equal(await comesBack(unknown, "fixed"), stalled, "a claim is no judgement");
    const events = () => unknown.log.events.filter((e) => e.name === "limit.unknown-judgement");
    assert.equal(events().length, 1, "one event for the question, not one per row");
  });

  it("without configured checks says so, instead of blaming the loop", async () => {
    for (const judged of ["infra-error", "unproven"]) {
      const s = await setup({
        limitsFor: () => ({
          limits: DEFAULT_LOOP_LIMITS,
          blockingSeverities: ["BLOCKER", "MAJOR"],
          stages: { internal: "required", external: "off" },
          checksConfigured: false,
        }),
      });
      assert.equal(await comesBack(s, judged), "park checks-not-configured");
    }
  });

  it("ends three unproven fixes of one finding in one notice", async () => {
    const s = await setup();
    assert.equal(await comesBack(s, "unproven"), "park no-progress-repeated-finding");
    const harness = createHarness();
    const pr = harness.addOptedInPr();
    // The router asks about its own pull request; the counts are those of the loop above.
    harness.governor = (question) => s.ask({ ...question, threadKey: THREAD, headSha: "h4" });
    await harness.run(harness.jobFor("pr.opened", pr.ref));
    // What is queued after a second event: no round, and still the one notice.
    const { queued: notices } = await harness.run(harness.jobFor("pr.labeled", pr.ref));
    assert.deepEqual(
      notices.map((job) => job.kind),
      ["run.notice"],
    );
    assert.equal(notices[0]?.payload["reason"], "no-progress-repeated-finding");
  });

  it("counts what a second round at the same head was judged", async () => {
    // A record of shadow mode counts while the repository is in that mode, and never once it is live.
    for (const [second, shadow, now] of [
      [null, false, false],
      ["deferred", false, false],
      ["deferred", true, false],
      ["deferred", true, true],
    ] as const) {
      const s = await setup({ isShadow: () => now });
      for (const head of ["h1", "h2", "h3"]) {
        await s.review(head, found("a"));
        await s.fix(head);
        await s.answered(head, "infra-error");
        if (second === null) continue;
        await s.fix(head);
        await s.effects.record(THREAD, "fix-claims", `${head}:2`, {
          claims: [{ fingerprint: { ...print("a") }, claimed: null, judged: second }],
          ...(shadow ? { shadow } : {}),
        });
      }
      await s.review("h4", found("a"));
      const counted = second !== null && shadow === now;
      const reason = counted ? "repeated-finding" : "findings-not-decreasing";
      assert.equal(await s.may("fix", "h4"), `park no-progress-${reason}`);
    }
  });

  it("counts the round after one that a crash left without a record", async () => {
    const s = await setup();
    for (const head of ["h1", "h2", "h3"]) {
      await s.review(head, found("a"));
      await s.fix(head);
      await s.fix(head);
      await s.effects.record(THREAD, "fix-claims", `${head}:2`, {
        claims: [{ fingerprint: { ...print("a") }, claimed: null, judged: "deferred" }],
      });
    }
    await s.review("h4", found("a"));
    assert.equal(await s.may("fix", "h4"), "park no-progress-repeated-finding");
  });

  it("a row nobody can read counts for nothing", async () => {
    const s = await setup();
    for (const head of ["h1", "h2", "h3"]) {
      await s.review(head, found("a"));
      await s.fix(head);
    }
    await s.answered("h1", "verified");
    await s.answered("h3", "verified");
    await s.effects.record(THREAD, "fix-claims", "h2", { claims: [null, { judged: "verified" }] });
    await s.review("h4", found("a"));
    assert.equal(await s.may("fix", "h4"), "park no-progress-findings-not-decreasing");
  });

  it("parks a reviewer that keeps asking for changes without a blocking finding", async () => {
    const s = await setup();
    const { stalledRounds } = DEFAULT_LOOP_LIMITS.noProgress;
    for (let i = 1; i <= stalledRounds; i += 1) {
      assert.equal(await s.may("fix", `h${i}`), "continue");
      const finding = { severity: "MINOR", fingerprint: { ...print(`f${i}`, "external") } };
      await s.verdicts.record({
        threadKey: THREAD,
        headSha: `h${i}`,
        source: "second-opinion",
        verdict: "changes",
        cycle: 0,
        detail: { findings: [finding] },
      });
    }
    assert.equal(await s.may("fix", "h9"), "park no-progress-only-minor-findings");
  });

  it("measures time from the recorded opt-in", async () => {
    const s = await setup();
    s.clock.advance(DEFAULT_LOOP_LIMITS.maxElapsedMs.max + 1);
    assert.equal(await s.may("review", "h1"), "park limit-max-elapsed");
    const [from, to] = [START, new Date(START.getTime() + 60_000)];
    const t = await setup({ workLog: { spans: () => Promise.resolve([{ from, to }]) } });
    t.clock.advance(DEFAULT_LOOP_LIMITS.maxElapsedMs.max + 1);
    assert.equal(await t.may("review", "h1"), "continue", "only running jobs count");
  });

  it("does not start the time anew when the opt-in is taken back and given again", async () => {
    const s = await setup();
    s.clock.advance(DEFAULT_LOOP_LIMITS.maxElapsedMs.max + 1);
    await s.optIns.close(THREAD);
    await s.optIns.open(THREAD, s.clock.now().toISOString());
    assert.equal(await s.may("review", "h1"), "park limit-max-elapsed");
  });

  it("a question that starts nothing says what an extension allows and spends none", async () => {
    const s = await setup();
    for (let i = 0; i < MAX.fix.perHead.max; i += 1) await s.spend("fix", "h1");
    const about = { threadKey: THREAD, headSha: "h1", step: "fix", planning: true } as const;
    assert.equal((await s.ask({ ...about, onlyAsking: true })).action, "stop");
    s.grants.add(THREAD, "c1", "h1", START);
    const spentOn = () => s.grants.rows.map(({ use }) => use?.limit);
    assert.equal((await s.ask({ ...about, onlyAsking: true })).action, "continue");
    assert.deepEqual(spentOn(), [undefined]);
    const told = s.log.events.filter(({ name }) => /^limit\.(reached|extended)$/u.test(name));
    assert.deepEqual(told, []);
    assert.equal((await s.ask(about)).action, "continue");
    assert.deepEqual(spentOn(), ["fix.max_rounds_per_head"]);
  });

  it("refuses to answer for a change nobody could measure, and stops one that is too large", async () => {
    const totals = { changedLines: null, files: null };
    const unmeasured = { unmeasured: "checkout-unreadable", totals } as const;
    const s = await setup({ measure: () => Promise.resolve(unmeasured) });
    s.grants.add(THREAD, "c1", "h1", START);
    await assert.rejects(s.may("review", "h1"), TransientError);
    assert.equal(s.grants.rows[0]?.use, null);
    // Only a planning question may go on without a size: the job that runs the step asks again.
    const planned = await setup({ measure: () => Promise.resolve(NOT_MEASURED_YET) });
    assert.equal(await planned.may("review", "h1"), "continue");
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

    const PASS = { verdict: "pass" } as const;

    it("an extended fix can still be reviewed: one command buys both rounds", async () => {
      const s = await setup();
      for (let i = 1; i <= MAX.review.perPr.max; i += 1) await s.review(`h${i}`, {}, PASS);
      for (let i = 1; i <= MAX.fix.perPr.max; i += 1) await s.fix(`h${i}`);
      assert.match(await s.may("fix", "new6"), /^park/u);
      s.grants.add(THREAD, "c1", "new6", START);
      assert.equal(await s.may("fix", "new6"), "continue");
      assert.match(await s.may("review", "new9"), /^park/u);
      await s.fix("new6", "new7");
      assert.match(
        await s.may("review", "new9"),
        /^park/u,
        "only the fixed head may use the round",
      );
      assert.equal(await s.may("review", "new7"), "continue");
      await s.review("new7", {}, PASS);
      assert.match(await s.may("review", "new7"), /^park/u);
      assert.match(await s.may("fix", "new7"), /^park/u);
      // A second command buys a second round, on top of the first.
      s.grants.add(THREAD, "c2", "new7", START);
      assert.equal(await s.may("fix", "new7"), "continue");
      await s.fix("new7", "new8");
      assert.equal(await s.may("review", "new8"), "continue");
    });

    it("the same holds when only the review round is missing", async () => {
      const s = await setup();
      for (let i = 1; i <= MAX.review.perPr.max; i += 1) await s.review(`h${i}`, {}, PASS);
      assert.equal(await s.may("fix", "new6"), "park limit-review-max-rounds-per-pr");
      s.grants.add(THREAD, "c1", "new6", START);
      assert.equal(await s.may("fix", "new6"), "continue");
      assert.equal(s.grants.rows[0]?.use?.limit, "fix.max_rounds_per_pr");
      await s.fix("new6", "new7");
      assert.equal(await s.may("review", "new7"), "continue");
    });

    it("an extension at one commit does not move a later stop for the pull request", async () => {
      const s = await setup();
      for (let i = 0; i < MAX.fix.perHead.max; i += 1) await s.fix("h3");
      assert.match(await s.may("fix", "h3"), /per-head$/u);
      s.grants.add(THREAD, "c1", "h3", START);
      assert.equal(await s.may("fix", "h3"), "continue");
      assert.equal(s.grants.rows[0]?.use?.limit, "fix.max_rounds_per_head");
      await s.fix("h3", "h4");
      for (let i = MAX.fix.perHead.max + 1; i < MAX.fix.perPr.max; i += 1) await s.fix("h4");
      assert.equal(await s.may("fix", "h5"), "park limit-fix-max-rounds-per-pr");
      const { max } = MAX.review.perPr;
      for (let i = 0; i < max; i += 1) await s.review(`r${i}`, {}, PASS);
      assert.equal(await s.may("review", "h5"), "park limit-review-max-rounds-per-pr");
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
      const limit = DEFAULT_LOOP_LIMITS.size.pr.maxChangedLines.max;
      const s = await setup({ measure: () => Promise.resolve(sized(2 * limit - 100)) });
      s.grants.add(THREAD, "c1", "h1", START);
      assert.equal(await s.may("review", "h1"), "continue");
      assert.equal(s.grants.rows[0]?.use?.amount, limit);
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

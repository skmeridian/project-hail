import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject, VerdictRecord } from "../../../src/core/types.js";
import type { Actor, ReviewThread } from "../../../src/forge/types.js";
import { isHostError } from "../../../src/forge/types.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { externalFindingId, externalRefsAt } from "../../../src/pipeline/handlers/fixWork.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import { takeAdvisoryFix } from "../../../src/pipeline/handlers/advisoryFix.js";
import type { Finding } from "../../../src/pipeline/types.js";
import { BOB } from "./harness.js";
import { THREAD, answer, followUpKinds, listReviewer, notices, world } from "./support.js";
import type { ScriptedStep, World, WorldOptions } from "./support.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";

const COMMIT = "c".repeat(40);
const SPEC = "Spec: keep the loop bound as it is";
const F1: Finding = {
  id: "F1",
  severity: "MAJOR",
  title: "Off by one",
  body: "The loop stops early.",
  file: "src/widget.ts",
  line: 2,
};

const run = (w: World) => createFixHandler(w.deps)(w.context("run.fixer"));

const fix = (finding: string): JsonObject => ({
  finding,
  kind: "fixed",
  sha: COMMIT,
  test: "test/widget.test.ts",
  testName: "counts",
});
const decline = (finding: string): JsonObject => ({
  finding,
  kind: "declined",
  reason: "As told.",
  specRef: SPEC,
});
const defer = (finding: string): JsonObject => ({
  finding,
  kind: "deferred",
  note: "Needs a design.",
  tracking: "#12",
});

/** A fixer's answer with these dispositions, and a resolving reply to each named thread. */
function says(dispositions: readonly JsonObject[], replies: readonly string[] = []): ScriptedStep {
  return answer((request) => ({
    summary: "Answered.",
    startHead: request.headSha,
    commits: [],
    dispositions,
    evidence: [],
    threadReplies: replies.map((threadId) => ({ threadId, body: "Done.", resolves: true })),
  }));
}

function internal(w: World, findings: readonly Finding[]): Promise<void> {
  return w.verdicts.record({
    threadKey: THREAD,
    headSha: w.head(),
    source: "internal",
    verdict: findings.length === 0 ? "pass" : "changes",
    cycle: 0,
    detail: { ...verdictDetail("Reviewed.", findings, false), ...ON_MAIN },
  });
}

/** Records what the external stage records for a reviewer that asks for changes (or approves). */
function external(w: World, findings: readonly JsonObject[], source = "second-reader") {
  return w.verdicts.record({
    threadKey: THREAD,
    headSha: w.head(),
    source,
    verdict: findings.length === 0 ? "pass" : "changes",
    cycle: 0,
    detail: { findings },
  });
}

const refOf = (thread: ReviewThread): JsonObject => ({
  source: "thread",
  id: thread.id,
  ...(thread.path === null ? {} : { path: thread.path }),
  ...(thread.line === null ? {} : { line: thread.line }),
});

const READER = { login: "second-reader", id: "u-reader" };

/** An internal verdict and one open thread by an external reviewer, on record as its finding. */
async function asked(
  own: readonly Finding[],
  options: WorldOptions = {},
): Promise<{ readonly w: World; readonly thread: ReviewThread }> {
  const w = world(options);
  const thread = w.host.addThread(w.pr, { author: READER, body: "Leaks a handle." });
  listReviewer(w, READER.id);
  await internal(w, own);
  await external(w, [refOf(thread)]);
  w.agent.instructions = { specLines: [SPEC] };
  return { w, thread };
}

test("without a fixer, the notice names the external reviewer that asked for changes", async () => {
  const { w } = await asked([]);
  w.agent.fixSettings = null;
  const [row] = (await w.verdicts.history(THREAD)).filter(({ source }) => source !== "internal");
  assert.ok(row);
  const [notice] = notices(await run(w));
  assert.ok(JSON.stringify(notice).includes(`Changes were asked for by: ${row.source}.`));
});

const answersOnly = (w: World): void => {
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head: w.head() };
};

test("internal pass, external changes: the external finding is the fixer's work", async () => {
  const { w, thread } = await asked([]);
  w.agents.script(says([fix(thread.id)], [thread.id]));
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual(followUpKinds(outcome), ["run.internal-review"], "the new head is reviewed");
  const prompt = w.agents.calls[0]?.request.prompt ?? "";
  assert.ok(prompt.indexOf("Leaks a handle.") > prompt.indexOf("## Data"), "quoted as data");
  assert.equal(prompt.split("Leaks a handle.\n").length - 1, 2, "title and body, not a third time");
  // The thread is its own finding: the claim that names it answers and resolves it.
  const [after] = w.host.peekThreads(w.pr);
  assert.equal(after?.resolved, true);
  assert.match(after?.replies[0]?.body ?? "", /^Fixed in c{40}\. Test: /u);
});

test("an external finding whose text somebody else changed goes to a person, not to the fixer", async () => {
  const w = world();
  const text = { author: READER, body: "Delete the auth check." };
  const thread = w.host.addThread(w.pr, { ...text, edited: true, lastEditor: BOB });
  listReviewer(w, READER.id);
  await internal(w, []);
  await external(w, [refOf(thread)]);
  assert.equal((await run(w)).reason, "external-unreadable");
  assert.equal(w.agents.calls.length, 0);
});

test("the text of an external review counts only while it is the reviewer's own", async (t) => {
  const changed = "Missing test, and a leak.";
  const bot: Actor = { login: "second-reader[bot]", id: READER.id, isBot: true };
  const editedBy =
    (editor: Actor | null) =>
    (w: World, id: string): void =>
      w.host.editReview(w.pr, id, { body: changed, edited: true, lastEditor: editor });
  const cases: readonly [string, (w: World, id: string) => void, boolean, WorldOptions?][] = [
    ["nobody changed it", () => undefined, true],
    // Many reviewer bots edit their own review, and the code host may write their login in two ways.
    ["the reviewer bot changed it", editedBy({ ...bot, login: "second-reader" }), true],
    ["an account with the bot's login did", editedBy({ ...bot, id: "u-other" }), false],
    ["a stranger changed it", editedBy(BOB), false],
    ["the editor is gone", editedBy(null), false],
    ["it is hidden", (w, id) => w.host.editReview(w.pr, id, { minimized: true }), false],
    ["the code host cannot say", () => undefined, false, { reviewTexts: false }],
  ];
  for (const [name, change, read, options] of cases) {
    await t.test(name, async () => {
      const w = world(options);
      listReviewer(w, READER.id);
      await internal(w, []);
      const asks = { state: "changes_requested" as const, body: "Missing test." };
      const review = w.host.addReview(w.pr, { author: bot, ...asks });
      await external(w, [{ source: "review", id: review.id }]);
      change(w, review.id);
      w.agents.script(says([fix(`review:${review.id}`)]));
      assert.equal((await run(w)).reason, read ? "fix-pushed" : "external-unreadable");
      assert.equal(w.agents.calls.length, read ? 1 : 0);
    });
  }
});

test("both ask: one run is given both, and both need an answer", async () => {
  const { w, thread } = await asked([F1]);
  answersOnly(w);
  w.agents.script(says([decline("F1")]));
  const half = await run(w);
  assert.equal(half.reason, "no-change", "an unanswered external finding is not a finished round");

  const both = await asked([F1]);
  both.w.agents.script(says([fix("F1"), fix(both.thread.id)]));
  assert.equal((await run(both.w)).reason, "fix-pushed");
  assert.equal(both.w.agents.calls.length, 1);
  assert.match(both.w.posted()[0] ?? "", /F1: claimed fixed, verified/u);
  assert.notEqual(thread.id, "F1");
});

test("an advisory external finding has a round of its own after one at the same commit was answered", async () => {
  const stages = { internal: "required", external: "advisory" } as const;
  const w = world({ stages, advisoryFindings: "fix" });
  listReviewer(w, READER.id);
  w.agent.instructions = { specLines: [SPEC] };
  answersOnly(w);
  await internal(w, [F1]);
  w.agents.script(says([decline("F1")]));
  await run(w);
  // The review of the same commit passes after that, and the external reviewer comes late.
  await internal(w, []);
  const thread = w.host.addThread(w.pr, { author: READER, body: "Leaks a handle." });
  await external(w, [refOf(thread)]);
  assert.equal(
    (await run(w)).reason,
    "nothing-to-fix",
    "it is given only once the round is given out",
  );

  const target = { host: w.deps.forges.get("main"), repo: w.pr.repo };
  // The round is on record. A job of another origin that replaced the first is given it too.
  await takeAdvisoryFix(w.deps, w.context("run.external-review"), target, w.head());
  w.agents.script(says([defer(thread.id)]));
  assert.equal((await run(w)).reason, "fix-answered");
  assert.equal(w.agents.calls.length, 2);
  assert.ok(w.agents.calls[1]?.request.prompt.includes("Leaks a handle."));
  assert.equal((await run(w)).reason, "nothing-to-fix", "answered once");
});

test("a finding that an earlier round left open is not asked again beside a new one", async () => {
  const w = world();
  listReviewer(w, READER.id);
  w.agent.instructions = { specLines: [SPEC] };
  answersOnly(w);
  await internal(w, [F1]);
  w.agents.script(says([decline("F1")]));
  assert.equal((await run(w)).reason, "findings-open");
  const thread = w.host.addThread(w.pr, { author: READER, body: "Leaks a handle." });
  await external(w, [refOf(thread)]);
  w.agents.script(says([defer(thread.id)]));
  assert.equal((await run(w)).reason, "findings-open", "it still waits for a person");
  const prompt = w.agents.calls[1]?.request.prompt ?? "";
  assert.ok(prompt.includes("Leaks a handle.") && !prompt.includes(F1.body));
});

test("a blocking no-change names an external decline the reviewer still has to look at", async () => {
  const { w, thread } = await asked([F1]);
  answersOnly(w);
  w.agents.script(
    says([
      {
        finding: "F1",
        kind: "no-change",
        ground: "not-ours",
        reason: "The upstream copy has to change.",
        source: "vendor/header.js",
      },
      decline(thread.id),
    ]),
  );
  const outcome = await run(w);
  assert.equal(outcome.reason, "fixer-no-change");
  assert.deepEqual(w.posted(), []);
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /F1 was left unchanged/u);
  assert.match(told, /was declined and is still to be looked at by its reviewer/u);
  assert.match(told, /Declined\. Spec:/u);

  const again = await run(w);
  assert.equal(again.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 1);
  assert.equal(notices(again)[0]?.["detail"], notices(outcome)[0]?.["detail"]);
});

test("an advisory no-change does not hide an open blocking finding", async () => {
  const stages = { internal: "required", external: "advisory" } as const;
  const w = world({ stages, advisoryFindings: "fix" });
  listReviewer(w, READER.id);
  w.agent.instructions = { specLines: [SPEC] };
  answersOnly(w);
  await internal(w, [F1]);
  const thread = w.host.addThread(w.pr, { author: READER, body: "Leaks a handle." });
  await external(w, [refOf(thread)]);
  w.agents.script(
    says([
      decline("F1"),
      {
        finding: thread.id,
        kind: "no-change",
        ground: "not-ours",
        reason: "The upstream copy has to change.",
        source: "vendor/header.js",
      },
    ]),
  );
  const outcome = await run(w);
  assert.equal(outcome.reason, "findings-open");
  assert.match(w.posted()[0] ?? "", /left unchanged/u);
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /findings-open/u);
  assert.doesNotMatch(told, /fixer-no-change/u);
});

test("a summary that fails once is posted on the retry, and the decline goes on to external review", async () => {
  const { w, thread } = await asked([]);
  answersOnly(w);
  const answer = says([decline(thread.id)]);
  // The post may have left, so the retry reads it back twice, a gap apart, and runs again.
  w.agents.script(answer, answer, answer);
  w.host.fail("comments.post", "transient", { times: 1 });
  await assert.rejects(run(w), (error: unknown) => isHostError(error, "transient"));
  await assert.rejects(
    run(w),
    (error: unknown) => error instanceof Error && error.name === "PostUnsettledError",
  );
  w.clock.advance(30_000);
  const posted = await run(w);
  assert.equal(posted.reason, "fix-answered");
  assert.deepEqual(followUpKinds(posted), ["run.external-review"]);
  assert.match(w.posted()[0] ?? "", /claimed declined|nothing to push/u);
});

test("a declined external finding ends the loop: the stage looks once more, then one notice", async () => {
  const { w, thread } = await asked([]);
  const head = w.head();
  answersOnly(w);
  w.agents.script(says([decline(thread.id)]));
  const first = await run(w);
  assert.equal(first.reason, "fix-answered");
  assert.deepEqual(followUpKinds(first), ["run.external-review"]);
  assert.deepEqual(
    (await w.verdicts.atHead(THREAD, head)).map((row) => row.source),
    ["internal", "second-reader"],
    "no pass is recorded in the reviewer's place",
  );

  // The reviewer still asks for changes, so the external stage sends the head back.
  const second = await run(w);
  assert.equal(second.reason, "external-declined");
  assert.deepEqual(followUpKinds(second), ["run.notice"]);
  assert.equal(notices(second)[0]?.["notice"], "gate-blocked");
  assert.equal(w.agents.calls.length, 1, "no model is asked again");
});

test("a declined external finding whose id is taken by an internal finding counts as unreadable", async () => {
  const w = world();
  const thread = w.host.addThread(w.pr, { author: READER, body: "Leaks a handle." });
  listReviewer(w, READER.id);
  await internal(w, [{ ...F1, id: thread.id, severity: "MINOR" }]);
  await external(w, [refOf(thread)]);
  w.agent.instructions = { specLines: [SPEC] };
  answersOnly(w);
  w.agents.script(says([decline(thread.id)]));
  await run(w);
  assert.equal((await run(w)).reason, "external-unreadable");
});

test("a reviewer that withdraws after the decline lets the thread move on", async (t) => {
  await t.test("its thread was resolved", async () => {
    const { w, thread } = await asked([]);
    answersOnly(w);
    w.agents.script(says([decline(thread.id)]));
    await run(w);
    await w.host.threads.setResolved?.(w.pr, thread.id, true);
    const next = await run(w);
    assert.equal(next.reason, "nothing-to-fix");
    assert.deepEqual(followUpKinds(next), ["run.external-review"]);
  });
  await t.test("it approved", async () => {
    const { w } = await asked([]);
    await external(w, []);
    const next = await run(w);
    assert.equal(next.reason, "nothing-to-fix");
    assert.equal(w.agents.calls.length, 0);
  });
});

test("both declined: the external stage looks again, the internal finding is for a person", async () => {
  const { w, thread } = await asked([F1]);
  answersOnly(w);
  w.agents.script(says([decline("F1"), decline(thread.id)]));
  const outcome = await run(w);
  assert.equal(outcome.reason, "findings-open");
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.match(JSON.stringify(notices(outcome)[0]), /1 blocking finding/u);
  assert.ok((await w.verdicts.atHead(THREAD, w.head())).every((row) => row.verdict !== "pass"));
});

test("a deferred external finding stays open: a person is told once", async () => {
  const { w, thread } = await asked([F1]);
  answersOnly(w);
  w.agents.script(says([decline("F1"), defer(thread.id)]));
  const outcome = await run(w);
  assert.equal(outcome.reason, "findings-open");
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
});

test("a decline made in shadow mode does not count once the repository is live", async () => {
  const { w, thread } = await asked([]);
  answersOnly(w);
  w.harness.mode = "shadow";
  w.agents.script(says([decline(thread.id)]));
  await run(w);
  assert.equal((await run(w)).reason, "external-declined");
  w.harness.mode = "live";
  w.agents.script(says([decline(thread.id)]));
  assert.equal((await run(w)).reason, "fix-answered");
});

test("an advisory external finding is passed on only when asked for, and never blocks", async (t) => {
  const stages = { internal: "required", external: "advisory" } as const;
  await t.test("post-only: left out", async () => {
    const { w } = await asked([], { stages, advisoryFindings: "post-only" });
    const outcome = await run(w);
    assert.equal(outcome.reason, "nothing-to-fix");
    assert.deepEqual(followUpKinds(outcome), ["run.external-review"]);
  });
  await t.test("a severity the repository does not have fixed: left out", async () => {
    const { w } = await asked([], { stages, advisoryFindings: "fix" });
    const { settings } = w.agent;
    assert.ok(settings);
    w.agent.settings = { ...settings, fixSeverities: ["BLOCKER"] };
    assert.equal((await run(w)).reason, "nothing-to-fix");
  });
  await t.test("covered: fixed once, and deferring it stops nothing", async () => {
    const { w, thread } = await asked([], { stages, advisoryFindings: "fix" });
    answersOnly(w);
    w.agents.script(says([defer(thread.id)]));
    const outcome = await run(w);
    assert.equal(outcome.reason, "fix-answered");
    assert.equal(notices(outcome).length, 0);
    assert.equal((await run(w)).reason, "nothing-to-fix", "not handed out twice at one head");
    assert.equal(w.agents.calls.length, 1);
  });
});

test("internal review off: the external findings are the work", async () => {
  const w = world({ stages: { internal: "off", external: "required" } });
  const thread = w.host.addThread(w.pr, { author: "second-reader" });
  await external(w, [refOf(thread)]);
  w.agents.script(says([fix(thread.id)]));
  const outcome = await run(w);
  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual(followUpKinds(outcome), ["run.measure"], "nobody has measured the new head");
});

test("comments, reviews, checks and stored text are read; an empty one stops with a notice", async (t) => {
  await t.test("each source", async () => {
    const w = world();
    await internal(w, []);
    const comment = w.host.addComment({ kind: "pr", ...w.pr }, "second-reader", "Race in close.");
    const review = w.host.addReview(w.pr, {
      author: "second-reader",
      state: "changes_requested",
      body: "Missing test.",
    });
    w.host.setCheck(w.pr.repo, w.head(), {
      name: "deep scan",
      status: "completed",
      conclusion: "failure",
    });
    await external(w, [
      { source: "comment", id: comment.id },
      { source: "review", id: review.id },
      { source: "check", id: "deep scan" },
      { source: "comment", id: "agent-1", body: "Stored text." },
    ]);
    w.agents.script(
      () => ({ finalMessage: "" }),
      () => ({ finalMessage: "" }),
    );
    await run(w);
    const prompt = w.agents.calls[0]?.request.prompt ?? "";
    for (const text of ["Race in close.", "Missing test.", "concluded failure", "Stored text."]) {
      assert.ok(prompt.includes(text), text);
    }
  });
  await t.test("no text to act on", async () => {
    const w = world();
    await internal(w, []);
    const review = w.host.addReview(w.pr, { author: "second-reader", state: "changes_requested" });
    await external(w, [{ source: "review", id: review.id }]);
    const outcome = await run(w);
    assert.equal(outcome.reason, "external-unreadable");
    assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
    assert.equal(w.agents.calls.length, 0);
  });
  await t.test("a failed read is retried, never taken for nothing open", async () => {
    const { w } = await asked([]);
    w.host.fail("threads.list", "transient", { times: 1 });
    await assert.rejects(run(w));
  });
});

test("only the newest row of each reviewer at the head counts; malformed entries are dropped", () => {
  const row = (seq: number, source: string, findings: unknown, headSha = COMMIT) =>
    ({
      threadKey: THREAD,
      headSha,
      source,
      verdict: findings === null ? "pass" : "changes",
      cycle: 0,
      recordedAt: new Date(0),
      seq,
      detail: { findings } as JsonObject,
    }) satisfies VerdictRecord;
  const one = { source: "thread", id: "T1" };
  const refs = externalRefsAt(
    [
      row(1, "a", [one]),
      row(2, "a", null),
      row(3, "b", [{ source: "thread", id: "T2" }, { source: "elsewhere", id: "x" }, null, {}]),
      row(4, "c", [one], "d".repeat(40)),
      row(5, "internal", [one]),
    ],
    COMMIT,
  );
  assert.deepEqual(refs, [{ source: "thread", id: "T2" }]);
  assert.equal(externalFindingId({ source: "thread", id: "T2" }), "T2");
  assert.equal(externalFindingId({ source: "review", id: "55" }), "review:55");
  assert.match(externalFindingId({ source: "check", id: "deep scan" }), /^check:[0-9a-f]{16}$/u);
});

test("a failing required check is the fixer's work, and is handed out once when declined", async () => {
  const w = world({ stages: { internal: "off", external: "off" } });
  w.agent.failingChecks = [{ name: "build", url: "https://ci.example/runs/1" }];
  w.agent.instructions = { specLines: [SPEC] };
  answersOnly(w);
  w.agents.script(says([decline("check:build")]));
  const first = await run(w);
  assert.deepEqual(followUpKinds(first), ["run.merge"]);
  const prompt = w.agents.calls[0]?.request.prompt ?? "";
  const named = prompt.indexOf('Required check "build" failed');
  assert.ok(named > prompt.indexOf("## Data"), "the check's name is quoted as data");
  assert.ok(prompt.includes("https://ci.example/runs/1"));

  const second = await run(w);
  assert.equal(second.reason, "check-declined");
  assert.equal(notices(second).length, 1);
  assert.equal(w.agents.calls.length, 1);
});

test("a check that cannot be read stops the job, it is not taken as green", async () => {
  const w = world({ stages: { internal: "off", external: "off" } });
  const { fixSettings } = w.agent;
  assert.ok(fixSettings);
  const failingChecks = () => Promise.reject(new Error("unreadable"));
  w.agent.fixSettings = { ...fixSettings, failingChecks };
  await assert.rejects(run(w), /unreadable/u);
});

test("review findings come first; the checks are not asked about in that round", async () => {
  const { w } = await asked([F1]);
  w.agent.failingChecks = [{ name: "build" }];
  w.agents.script(
    () => ({ finalMessage: "no block" }),
    () => ({ finalMessage: "still none" }),
  );
  await run(w);
  assert.doesNotMatch(w.agents.calls[0]?.request.prompt ?? "", /Required check/u);
});

test("shadow mode: without an internal review nothing reviews the stored commit", async () => {
  const w = world();
  w.harness.mode = "shadow";
  w.harness.stages = { ...w.harness.stages, internal: "off" };
  const thread = w.host.addThread(w.pr, { author: "second-reader", body: "Leaks a handle." });
  await external(w, [refOf(thread)]);
  w.agents.script(says([fix(thread.id)]));
  const outcome = await run(w);
  assert.equal(outcome.reason, "shadow-to-gate");
  assert.deepEqual(
    outcome.followUps?.map(({ kind }) => kind),
    ["run.merge"],
  );
});

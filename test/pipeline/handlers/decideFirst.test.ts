/**
 * The read-only decision in front of the fixer, through the fake agent and the
 * fake host git. The setting is off unless a test turns it on.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { OutcomeWithFollowUps } from "../../../src/core/followUps.js";
import { TransientError } from "../../../src/core/types.js";
import type { JsonObject } from "../../../src/core/types.js";
import { commandHandler } from "../../../src/pipeline/handlers/command.js";
import { arriveAtHead } from "../../../src/pipeline/handlers/commandTime.js";
import { FIX_DECISION_UNANSWERED_EFFECT } from "../../../src/pipeline/handlers/decideFirst.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { NoAgentNowError } from "../../../src/pipeline/handlers/agentTurn.js";
import { unansweredDecisionWhy } from "../../../src/pipeline/handlers/fixAfter.js";
import { EXTERNAL_DECLINED_EFFECT } from "../../../src/pipeline/handlers/fixWork.js";
import { noticeHandler } from "../../../src/pipeline/handlers/notice.js";
import { diffHash } from "../../../src/pipeline/handlers/reviewedBase.js";
import type { NoncedRunRequest } from "../../../src/pipeline/handlers/ports.js";
import { formatResultBlock } from "../../../src/pipeline/protocol/parse.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import type { Finding } from "../../../src/pipeline/types.js";
import type { ReviewThread } from "../../../src/forge/types.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { BOB, MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";
import { THREAD, answer, fails, followUpKinds, listReviewer, notices, world } from "./support.js";
import type { ScriptedStep, World, WorldOptions } from "./support.js";

const COMMIT = "c".repeat(40);
const NEXT = "d".repeat(40);
const BASE = "b".repeat(40);
/** Long enough to count, short enough to quote whole in a notice. */
const PASSAGE = "Keep this header exactly as the upstream copy has it.";
/** The whole line. Longer than the quote, so a notice that prints only the quote fails. */
const LINE = `${PASSAGE} Leave the rest of the line.`;
const WIDGET = "export const n = 1;\n";
const WIDGET_TEXT = `${WIDGET}${LINE}\n`;
const RULE = `The rule stands.\n${LINE}\n`;

const F1: Finding = {
  id: "F1",
  severity: "MAJOR",
  title: "Off by one",
  body: "The loop stops early.",
  file: "src/widget.ts",
  line: 2,
};

const F2: Finding = {
  id: "F2",
  title: "Other bug",
  body: "The name is wrong.",
  severity: "MAJOR",
  file: "src/other.ts",
  line: 4,
};

const F3: Finding = {
  id: "F3",
  title: "Names",
  body: "The name is missing.",
  severity: "MAJOR",
  file: "src/names.ts",
  line: 8,
};

function run(w: World, payload: JsonObject = {}) {
  return createFixHandler(w.deps)(w.context("run.fixer", payload));
}

function recordVerdict(w: World, findings: readonly Finding[] = [F1]): Promise<void> {
  return w.verdicts.record({
    threadKey: THREAD,
    headSha: w.head(),
    source: "internal",
    verdict: "changes",
    cycle: 1,
    detail: { ...verdictDetail("Problems found.", findings, false), ...ON_MAIN },
  });
}

async function ready(
  options: WorldOptions & { readonly findings?: readonly Finding[] } = {},
): Promise<World> {
  const w = world(options);
  await recordVerdict(w, options.findings);
  return w;
}

function enable(w: World, models: readonly string[] = ["alpha-model"]): void {
  const { fixSettings } = w.agent;
  if (fixSettings === null) throw new Error("the world has no fixer");
  w.agent.fixSettings = {
    ...fixSettings,
    decideFirst: {
      ...fixSettings.decideFirst,
      enabled: true,
      models,
      timeoutMs: 120_000,
      template: "Decide.\n",
    },
  };
}

function plant(w: World, commit: string, path: string, text: string): void {
  w.checkouts.blobs.set(`${commit}\0${path}`, text);
}

/**
 * Plants `text` at `commit`. The base gets `base` once, so a later head can
 * differ without the base copy changing. The merge base is that commit.
 */
function plantHead(w: World, commit: string, path: string, text: string, base = text): void {
  w.checkouts.mergeBaseSha = BASE;
  const key = `${BASE}\0${path}`;
  if (!w.checkouts.blobs.has(key)) plant(w, BASE, path, base);
  plant(w, commit, path, text);
}

/** The head file the finding names, and the file the passage is quoted from. */
function plantPair(w: World, commit: string, widget = WIDGET_TEXT, rule = RULE): void {
  plantHead(w, commit, "src/widget.ts", widget, WIDGET_TEXT);
  plantHead(w, commit, "docs/rule.md", rule, RULE);
}

function decision(findings: readonly unknown[]): ScriptedStep {
  return answer(() => ({ findings }));
}

function rawDecision(value: unknown): ScriptedStep {
  return answer((request: NoncedRunRequest) => formatResultBlock(value, request.resultNonce));
}

/** A withhold on `elsewhere`: the passage has to be in the file at the head. */
function elsewhere(id: string, source: string): unknown {
  return {
    id,
    remedy: "Leave the upstream copy.",
    elsewhere: true,
    person: false,
    rule: false,
    wrong: false,
    reason: "The header is an upstream copy.",
    evidence: [{ for: "elsewhere", source, quote: PASSAGE }],
  };
}

/** `wrong` with no ground. Stored, and it does not withhold. */
function wrongOnly(id: string): unknown {
  return {
    id,
    remedy: "The finding does not hold.",
    elsewhere: false,
    person: false,
    rule: false,
    wrong: true,
    reason: "The loop bound is already what was asked for.",
    evidence: [],
  };
}

function fixed(dispositions: readonly unknown[]): ScriptedStep {
  return answer((request: NoncedRunRequest) => ({
    summary: "Fixed the loop bound.",
    startHead: request.headSha,
    commits: [COMMIT],
    dispositions,
    evidence: [{ command: "pnpm test", outcome: "passed" }],
    threadReplies: [],
  }));
}

const fixedF1 = fixed([
  {
    finding: "F1",
    kind: "fixed",
    sha: COMMIT,
    test: "test/widget.test.ts",
    testName: "counts",
  },
]);

const fixedF2 = fixed([
  {
    finding: "F2",
    kind: "fixed",
    sha: COMMIT,
    test: "test/widget.test.ts",
    testName: "counts",
  },
]);

function names(w: World, event: string): JsonObject[] {
  return w.log.events
    .filter((entry) => entry.name === event)
    .map((entry) => entry.fields as JsonObject);
}

function spent(w: World, headSha: string, step: string): Promise<number> {
  return w.steps.read({ threadKey: THREAD, headSha, step });
}

test("the decision is off by default, so the fixer is the only call", async () => {
  const w = await ready();
  w.agents.script(fixedF1);
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.equal(w.checkouts.acquired.length, 0);
  assert.equal(w.agents.calls.length, 1);
  assert.equal(w.agents.calls[0]?.request.profile, "workspace-write");
  assert.deepEqual(names(w, "fix.decide.skipped"), []);
  assert.deepEqual(names(w, "fix.decide.done"), []);
});

test("every blocking finding withheld: one notice, no fixer, and the gate is not handed it back", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script(decision([elsewhere("F1", "src/widget.ts")]));
  const outcome = await run(w);

  assert.equal(outcome.reason, "fixer-no-change");
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.equal(notices(outcome).length, 1);
  assert.equal(w.agents.calls.length, 1);
  assert.equal(w.agents.calls[0]?.request.profile, "read-only");
  assert.equal(w.agents.calls[0]?.request.role, "fix");
  assert.equal(w.agents.calls[0]?.request.timeoutMs, 120_000);
  assert.equal(w.agents.calls[0]?.request.idleTimeoutMs, 120_000);
  assert.equal(w.checkouts.acquired[0]?.profile, "read-only");
  assert.equal(w.checkouts.released, 1);
  assert.equal(w.fixCheckouts.calls.length, 0, "the fixer never got a checkout");
  assert.equal(w.budget.settled.length, 1, "the decision is counted, and nothing else ran");
  assert.equal(await spent(w, head, "fix-run"), 0);
  assert.equal(await spent(w, head, "fix"), 0);
  assert.equal(await w.effects.has(THREAD, "fix-left-queue", head), false);
  assert.equal(await w.effects.has(THREAD, "fix-no-work", head), false);
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /A read-only look left a finding unchanged, and the finding stays open/u);
  assert.match(told, /copy from outside this repository/u);
  assert.match(told, /src\/widget\.ts/u);
  assert.match(told, /Keep this header exactly as the upstream copy has it/u);
  assert.match(told, /Leave the rest of the line/u);
  assert.match(told, /The header is an upstream copy/u);
  assert.match(told, /Changed by this pull request/u);
  assert.doesNotMatch(told, /The fixer left a finding unchanged/u);
  const [withheld] = names(w, "fix.decide.withheld");
  assert.deepEqual(withheld, {
    id: "F1",
    ground: "not-ours",
    file: "src/widget.ts",
    chars: PASSAGE.length,
    hash: diffHash(PASSAGE),
  });
  assert.equal(JSON.stringify(withheld).includes(PASSAGE), false);
  const [done] = names(w, "fix.decide.done");
  assert.equal(done?.["asked"], 1);
  assert.equal(done?.["withheld"], 1);
  assert.equal(done?.["wrong"], 0);
  assert.equal(typeof done?.["durationMs"], "number");

  const again = await run(w);
  assert.equal(again.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 1, "a second job at this head does not ask again");
  assert.equal(w.checkouts.acquired.length, 1);
  assert.deepEqual(followUpKinds(again), ["run.notice"]);
  assert.equal(again.followUps?.[0]?.dedupeKey, outcome.followUps?.[0]?.dedupeKey);
  assert.equal(notices(again)[0]?.["what"], notices(outcome)[0]?.["what"]);
  assert.equal(names(w, "fix.decide.done").length, 1);
});

test("a person may requeue a head whose every finding was already withheld", async () => {
  const w = await ready();
  enable(w);
  plantHead(w, w.head(), "src/widget.ts", WIDGET_TEXT);
  w.host.setQueueState(w.pr, "queued");
  w.agents.script(decision([elsewhere("F1", "src/widget.ts")]));
  assert.equal((await run(w)).reason, "fixer-no-change");
  const queue = w.host.mergeQueue;
  assert.ok(queue);
  const dequeues = w.host.callsTo("mergeQueue.dequeue").length;

  w.host.setQueueState(w.pr, "queued");
  assert.equal((await run(w)).reason, "fixer-no-change");
  assert.notEqual(await queue.entry(w.pr), null);
  assert.equal(w.host.callsTo("mergeQueue.dequeue").length, dequeues);
});

test("a withheld finding is kept from the fixer, and the summary names it", async () => {
  const w = await ready({ findings: [F1, F2] });
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script(decision([elsewhere("F1", "src/widget.ts"), wrongOnly("F2")]), fixedF2);
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual(followUpKinds(outcome), ["run.internal-review"]);
  assert.equal(notices(outcome).length, 0);
  assert.equal(w.agents.calls[0]?.request.profile, "read-only");
  assert.match(w.agents.calls[0]?.request.prompt ?? "", /Off by one/u);
  assert.match(w.agents.calls[0]?.request.prompt ?? "", /Other bug/u);
  const prompt = w.agents.calls[1]?.request.prompt ?? "";
  assert.equal(w.agents.calls[1]?.request.profile, "workspace-write");
  assert.equal(w.agents.calls[1]?.request.timeoutMs, 600_000);
  assert.equal(w.agents.calls[1]?.request.idleTimeoutMs, undefined);
  assert.match(prompt, /Other bug/u);
  assert.doesNotMatch(prompt, /Off by one/u);
  const [summary] = w.posted();
  assert.match(summary ?? "", /What the host found:/u);
  assert.match(summary ?? "", /F1 was left unchanged/u);
  assert.match(summary ?? "", /Keep this header exactly as the upstream copy has it/u);
  assert.match(summary ?? "", /Leave the rest of the line/u);
  assert.match(summary ?? "", /The header is an upstream copy/u);
  assert.match(summary ?? "", /Changed by this pull request/u);
  assert.equal(w.budget.settled.length, 2);
});

test("when nothing is pushed, the one notice names the finding the decision withheld", async () => {
  const w = await ready({ findings: [F1, F2] });
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(
    decision([elsewhere("F1", "src/widget.ts"), wrongOnly("F2")]),
    fixed([{ finding: "F2", kind: "deferred", note: "Needs a design.", tracking: "#12" }]),
  );
  const outcome = await run(w);

  assert.equal(outcome.reason, "fixer-no-change");
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.deepEqual(w.posted(), [], "the notice is the only text");
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /A read-only look left a finding unchanged/u);
  assert.match(told, /Keep this header exactly as the upstream copy has it/u);
  assert.match(told, /Leave the rest of the line/u);
  assert.match(told, /The header is an upstream copy/u);
  assert.match(told, /F2: Deferred to #12/u);
  assert.doesNotMatch(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
});

test("a rule the pull request adds does not withhold the finding", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  w.checkouts.mergeBaseSha = BASE;
  plant(w, head, "src/widget.ts", `${WIDGET}${PASSAGE}\n`);
  plant(w, BASE, "src/widget.ts", `${WIDGET}The old file has no such sentence.\n`);
  w.agents.script(
    decision([
      {
        id: "F1",
        remedy: "The repository's rule forbids the change.",
        elsewhere: false,
        person: false,
        rule: true,
        wrong: false,
        reason: "The rule was written for this.",
        evidence: [{ for: "rule", source: "src/widget.ts", quote: PASSAGE }],
      },
    ]),
    fixedF1,
  );
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
  assert.deepEqual(names(w, "fix.decide.withheld"), []);
  assert.equal(names(w, "fix.decide.done")[0]?.["withheld"], 0);
});

function unread(text = "I will not answer."): ScriptedStep {
  return () => ({ finalMessage: text });
}

test("a model that is not on the list is not asked, and the fixer still runs", async () => {
  const w = await ready();
  const head = w.head();
  enable(w, ["other"]);
  plant(w, head, "src/widget.ts", `${WIDGET}${PASSAGE}\n`);
  w.agents.script(fixedF1);
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.equal(w.agents.calls.length, 1);
  assert.equal(w.agents.calls[0]?.request.profile, "workspace-write");
  assert.equal(w.runs.started.length, 2, "the decision opened a run and then did not use it");
  assert.equal(w.runs.started[0]?.role, "fix");
  assert.equal(w.runs.finished.get("run-1")?.failure, null);
  assert.equal(w.runs.finished.get("run-1")?.state, "exited");
  assert.equal(w.budget.released.length, 1);
  assert.equal(w.budget.settled.length, 1);
  assert.deepEqual(names(w, "fix.decide.skipped"), [{ head, reason: "model" }]);
  assert.equal(names(w, "fix.decide.done").length, 0);
});

test("a person's request skips the decision, and a stored withhold does not apply", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script(decision([elsewhere("F1", "src/widget.ts")]), fixedF1);
  const first = await run(w);
  assert.equal(first.reason, "fixer-no-change");

  const asked = await run(w, { askedIn: "comment-9" });
  assert.equal(asked.reason, "fix-pushed");
  assert.equal(w.agents.calls.length, 2);
  assert.equal(w.agents.calls[1]?.request.profile, "workspace-write");
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "asked");
  assert.equal(names(w, "fix.decide.done").length, 1);
});

test("a job that comes back after the decision does not ask again", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  w.agents.script((_runner, request) => {
    w.revokeConsent();
    return {
      finalMessage: `Done.\n\n${formatResultBlock({ findings: [wrongOnly("F1")] }, request.resultNonce)}\n`,
    };
  });
  const first = await run(w);
  assert.equal(first.reason, "no-consent");
  assert.equal(w.agents.calls.length, 1);
  assert.equal(names(w, "fix.decide.wrong").length, 1);
  assert.equal(names(w, "fix.decide.withheld").length, 0);
  assert.equal(await spent(w, head, "fix"), 0);

  w.host.editPr(w.pr, { labels: ["bot"] }, MONA);
  w.agents.script(fixedF1);
  const again = await run(w);
  assert.equal(again.reason, "fix-pushed");
  assert.equal(w.agents.calls.length, 2);
  assert.equal(w.agents.calls[1]?.request.profile, "workspace-write");
  assert.equal(names(w, "fix.decide.done").length, 1);
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "answered");
  assert.equal(await spent(w, head, "fix-run"), 1);
  assert.equal(await spent(w, head, "fix"), 0);
});

/** Withholds F1 from a passage in docs/rule.md, then moves the head. */
async function withheldThen(w: World, next: (head: string) => void): Promise<string> {
  const head = w.head();
  enable(w);
  plantPair(w, head);
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const first = await run(w);
  assert.equal(first.reason, "fixer-no-change");
  w.host.pushHead(w.pr, NEXT);
  await recordVerdict(w);
  next(head);
  return head;
}

test("a withhold carries while the finding's file and the quoted file are unchanged", async () => {
  const w = await ready();
  await withheldThen(w, () => {
    plantPair(w, NEXT);
  });
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.notEqual(again.summary, "stopped: fixer-no-change, already told");
  assert.deepEqual(followUpKinds(again), ["run.notice"]);
  const told = JSON.stringify(notices(again)[0]);
  assert.match(told, /The header is an upstream copy/u);
  assert.match(told, /Leave the rest of the line/u);
  assert.equal(w.agents.calls.length, 1, "the same bytes are not asked again");
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "carried");
});

test("a carry is silent only after the notice was posted", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantPair(w, head);
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const first = await run(w);
  assert.equal(first.reason, "fixer-no-change");
  const job = first.followUps?.[0];
  assert.ok(job);
  const posted = await noticeHandler(w.deps)(w.context("run.notice", job.payload));
  assert.equal(posted.reason, "posted");
  assert.equal(names(w, "notice.posted").length, 1);

  w.host.pushHead(w.pr, NEXT);
  await recordVerdict(w);
  plantPair(w, NEXT);
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.equal(again.summary, "stopped: fixer-no-change, already told");
  assert.deepEqual(again.followUps ?? [], []);
  assert.equal(names(w, "notice.posted").length, 1);
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "carried");
  assert.equal(await w.effects.has(THREAD, "notice.terminal", NEXT), true);
});

test("a new open finding is told even when the other one was told before", async () => {
  const w = await ready();
  enable(w);
  plantPair(w, w.head());
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const job = (await run(w)).followUps?.[0];
  assert.ok(job);
  await noticeHandler(w.deps)(w.context("run.notice", job.payload));

  w.host.pushHead(w.pr, NEXT);
  await recordVerdict(w, [F1, F2]);
  plantPair(w, NEXT);
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head: NEXT };
  w.agents.script(
    decision([wrongOnly("F2")]),
    fixed([{ finding: "F2", kind: "deferred", note: "Needs a design.", tracking: "#12" }]),
  );
  const next = await run(w);
  assert.equal(next.reason, "fixer-no-change");
  assert.match(JSON.stringify(notices(next)[0]), /F2: Deferred to #12/u);
  const retried = await run(w);
  assert.match(JSON.stringify(notices(retried)[0]), /F2: Deferred to #12/u);
  assert.equal(w.agents.calls.length, 3, "the retry asks nobody");
});

test("another finding that a later review gives the same id reaches the fixer", async () => {
  const w = await ready();
  enable(w);
  plantPair(w, w.head());
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  assert.equal((await run(w)).reason, "fixer-no-change");

  await recordVerdict(w, [{ ...F1, title: "Leaks a handle", body: "Never closed." }]);
  w.agents.script(decision([wrongOnly("F1")]), fixedF1);
  assert.equal((await run(w)).reason, "fix-pushed");
  assert.match(w.agents.calls[2]?.request.prompt ?? "", /Leaks a handle/u);
});

test("a carried finding is named in the summary of the finding that is still fixed", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantPair(w, head);
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  assert.equal((await run(w)).reason, "fixer-no-change");

  w.host.pushHead(w.pr, NEXT);
  plantPair(w, NEXT);
  await recordVerdict(w, [F1, F2]);
  w.agents.script(decision([wrongOnly("F2")]), fixedF2);
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.equal(notices(outcome).length, 0);
  assert.equal(w.agents.calls.length, 3);
  assert.equal(w.agents.calls[1]?.request.profile, "read-only");
  assert.doesNotMatch(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /Other bug/u);
  assert.doesNotMatch(w.agents.calls[2]?.request.prompt ?? "", /Off by one/u);
  const [summary] = w.posted();
  assert.match(summary ?? "", /F1 was left unchanged/u);
  assert.match(summary ?? "", /Keep this header exactly as the upstream copy has it/u);
  assert.match(summary ?? "", /Leave the rest of the line/u);
  assert.match(summary ?? "", /The header is an upstream copy/u);
  assert.doesNotMatch(summary ?? "", /Added by this pull request/u);
  assert.doesNotMatch(summary ?? "", /Changed by this pull request/u);
});

test("a change of the finding's file asks again", async () => {
  const w = await ready();
  await withheldThen(w, () => {
    plantPair(w, NEXT, `${WIDGET}changed\n`);
  });
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 2);
  assert.equal(w.agents.calls[1]?.request.profile, "read-only");
  assert.equal(w.agents.calls[1]?.request.headSha, NEXT);
});

test("a change of a quoted file asks again", async () => {
  const w = await ready();
  await withheldThen(w, () => {
    plantPair(w, NEXT, WIDGET, "The rule was rewritten and the old sentence is gone.\n");
  });
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]), fixedF1);
  const again = await run(w);

  assert.equal(again.reason, "fix-pushed");
  assert.equal(w.agents.calls[1]?.request.profile, "read-only");
  assert.equal(w.agents.calls[1]?.request.headSha, NEXT);
  assert.match(w.agents.calls[2]?.request.prompt ?? "", /Off by one/u);
});

test("a change of the Spec lines asks again", async () => {
  const w = await ready();
  w.agent.instructions = { specLines: ["Spec: keep the loop bound as it is"] };
  await withheldThen(w, () => {
    plantPair(w, NEXT);
    w.agent.instructions = { specLines: ["Spec: the bound may change"] };
  });
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 2);
  assert.equal(w.agents.calls[1]?.request.profile, "read-only");
});

test("a person's request at a later head does not carry a withhold", async () => {
  const w = await ready();
  await withheldThen(w, () => {
    plantPair(w, NEXT);
  });
  w.agents.script(fixedF1);
  const again = await run(w, { askedIn: "comment-9" });

  assert.equal(again.reason, "fix-pushed");
  assert.equal(w.agents.calls.length, 2);
  assert.equal(w.agents.calls[1]?.request.profile, "workspace-write");
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "asked");
  assert.equal(names(w, "fix.decide.done").length, 1);
});

test("the decision is not a fix round", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  w.agents.script(decision([wrongOnly("F1")]), fixedF1);
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.equal(await spent(w, head, "fix-run"), 1);
  assert.equal(await spent(w, head, "fix"), 0);
  assert.equal(w.governor.questions.length, 2, "the decision adds no question of its own");
  assert.equal(w.governor.questions[0]?.step, "fix");
  assert.ok(
    w.governor.questions[1]?.push,
    "the second question is the push the fixer already asks",
  );
  assert.equal(w.agent.looks, 2, "the decision and the fixer each take one look");
});

test("shadow mode still asks, and a full withhold is a notice rather than a shadowed fix", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  w.harness.mode = "shadow";
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script(decision([elsewhere("F1", "src/widget.ts")]));
  const outcome = await run(w);

  assert.equal(outcome.reason, "fixer-no-change");
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  assert.equal(w.head(), head);
  assert.equal(w.agents.calls.length, 1);
  assert.equal(w.agents.calls[0]?.request.profile, "read-only");
  assert.equal(
    w.fixCheckouts.calls.some((call) => call.startsWith("push")),
    false,
  );
  assert.equal(
    w.effects.all().some((row) => row.kind === "fix-shadowed"),
    false,
  );
});

test("a failing check is never asked about", async () => {
  const w = world({ stages: { internal: "off", external: "off" } });
  w.agent.failingChecks = [{ name: "build" }];
  enable(w);
  w.agents.script(
    () => ({ finalMessage: "no block" }),
    () => ({ finalMessage: "still none" }),
  );
  const head = w.head();
  await run(w);

  assert.ok(w.agents.calls.length >= 1);
  assert.ok(w.agents.calls.every((call) => call.request.profile === "workspace-write"));
  assert.equal(w.checkouts.acquired.length, 0);
  assert.deepEqual(names(w, "fix.decide.skipped"), [{ head, reason: "checks" }]);
  assert.equal(names(w, "fix.decide.done").length, 0);
});

test("an earlier no-change stays in the notice beside a deferral from the next round", async () => {
  const w = await ready();
  const head = w.head();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(
    fixed([
      {
        finding: "F1",
        kind: "no-change",
        ground: "not-ours",
        reason: "The upstream copy has to change.",
        source: "vendor/header.js",
      },
    ]),
  );
  assert.equal((await run(w)).reason, "fixer-no-change");

  await recordVerdict(w, [F1, F3]);
  w.agents.script(
    fixed([{ finding: "F3", kind: "deferred", note: "Needs a design.", tracking: "#12" }]),
  );
  assert.equal((await run(w)).reason, "findings-open");
  assert.doesNotMatch(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /Names/u);

  const next = await run(w);
  assert.equal(next.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 2, "neither finding is asked again");
  const told = JSON.stringify(notices(next)[0]);
  assert.match(told, /F1 was left unchanged/u);
  assert.match(told, /F3: Deferred to #12/u);
});

test("a retry after the decision keeps a withheld finding out of the fixer", async () => {
  const w = await ready({ findings: [F1, F2] });
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script((_runner, request) => {
    w.revokeConsent();
    return {
      finalMessage: `Done.\n\n${formatResultBlock({ findings: [elsewhere("F1", "src/widget.ts"), wrongOnly("F2")] }, request.resultNonce)}\n`,
    };
  });
  const first = await run(w);
  assert.equal(first.reason, "no-consent");
  assert.equal(names(w, "fix.decide.withheld").length, 1);

  w.host.editPr(w.pr, { labels: ["bot"] }, MONA);
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(
    fixed([{ finding: "F2", kind: "deferred", note: "Needs a design.", tracking: "#12" }]),
  );
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "answered");
  assert.doesNotMatch(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /Other bug/u);
  const told = JSON.stringify(notices(again)[0]);
  assert.match(told, /F1 was left unchanged/u);
  assert.match(told, /The header is an upstream copy/u);
  assert.match(told, /Leave the rest of the line/u);
  assert.match(told, /F2: Deferred to #12/u);
});

test("a withhold named only in a summary is told when a later head carries it alone", async () => {
  const w = await ready({ findings: [F1, F2] });
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.fixCheckouts.pushOutcome = { kind: "pushed", head: NEXT, files: 1 };
  w.agents.script(decision([elsewhere("F1", "src/widget.ts"), wrongOnly("F2")]), fixedF2);
  const pushed = await run(w);

  assert.equal(pushed.reason, "fix-pushed");
  assert.equal(notices(pushed).length, 0);
  assert.match(w.posted()[0] ?? "", /F1 was left unchanged/u);
  assert.equal(w.head(), NEXT);

  plant(w, NEXT, "src/widget.ts", WIDGET_TEXT);
  await recordVerdict(w, [F1]);
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.deepEqual(followUpKinds(again), ["run.notice"]);
  const told = JSON.stringify(notices(again)[0]);
  assert.match(told, /The header is an upstream copy/u);
  assert.match(told, /Leave the rest of the line/u);
  assert.match(told, /Changed by this pull request/u);
});

test("an unknown merge base does not treat the file as new", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plant(w, head, "vendor/header.js", `${LINE}\n`);
  w.host.setFiles(w.pr, [{ path: "vendor/header.js", status: "added" }]);
  w.agents.script(decision([elsewhere("F1", "vendor/header.js")]), fixedF1);
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.deepEqual(names(w, "fix.decide.withheld"), []);
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
});

test("a sign-off demanded only by text or a file this pull request adds does not withhold", async (t) => {
  const sign = (claim: "person" | "rule", source: string): unknown => ({
    id: "F1",
    remedy: "A person has to sign off.",
    elsewhere: false,
    person: claim === "person",
    rule: claim === "rule",
    wrong: false,
    reason: "The header needs a sign-off.",
    evidence: [{ for: claim, source, quote: PASSAGE }],
  });

  await t.test("text added to a file that already existed", async () => {
    const w = await ready();
    const head = w.head();
    enable(w);
    w.checkouts.mergeBaseSha = BASE;
    plant(w, head, "src/widget.ts", WIDGET_TEXT);
    plant(w, BASE, "src/widget.ts", `${WIDGET}The old file has no such sentence.\n`);
    w.agents.script(decision([sign("person", "src/widget.ts")]), fixedF1);
    const outcome = await run(w);

    assert.equal(outcome.reason, "fix-pushed");
    assert.deepEqual(names(w, "fix.decide.withheld"), []);
    assert.match(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
  });

  await t.test("a file this pull request adds", async () => {
    const w = await ready();
    const head = w.head();
    enable(w);
    w.checkouts.mergeBaseSha = BASE;
    plant(w, head, "vendor/header.js", `${LINE}\n`);
    w.host.setFiles(w.pr, [{ path: "vendor/header.js", status: "added" }]);
    w.agents.script(decision([sign("rule", "vendor/header.js")]), fixedF1);
    const outcome = await run(w);

    assert.equal(outcome.reason, "fix-pushed");
    assert.deepEqual(names(w, "fix.decide.withheld"), []);
    assert.match(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
  });
});

test("a new vendored file with its origin is withheld, and the notice says it was added", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  w.checkouts.mergeBaseSha = BASE;
  plant(w, head, "vendor/header.js", `${LINE}\n`);
  w.host.setFiles(w.pr, [{ path: "vendor/header.js", status: "added" }]);
  w.agents.script(decision([elsewhere("F1", "vendor/header.js")]));
  const outcome = await run(w);

  assert.equal(outcome.reason, "fixer-no-change");
  assert.deepEqual(followUpKinds(outcome), ["run.notice"]);
  const told = JSON.stringify(notices(outcome)[0]);
  assert.match(told, /Added by this pull request/u);
  assert.match(told, /The header is an upstream copy/u);
  assert.match(told, /Leave the rest of the line/u);
  assert.match(told, /vendor\/header\.js/u);
  assert.doesNotMatch(told, /Changed by this pull request/u);
});

/** Withholds every blocking finding, posts the one notice, and leaves the gate to run. */
async function withholdAll(
  h: StageHarness,
): Promise<{ readonly key: string; readonly head: string }> {
  h.gateConfig = { ...h.gateConfig, internalReview: "required" };
  const pr = h.addOptedInPr({
    number: 7,
    files: [{ path: "src/widget.ts", status: "modified" }],
  });
  const { fixSettings } = h.agent;
  if (fixSettings === null) throw new Error("the world has no fixer");
  h.agent.fixSettings = {
    ...fixSettings,
    decideFirst: {
      ...fixSettings.decideFirst,
      enabled: true,
      models: ["alpha-model"],
      timeoutMs: 120_000,
      template: "Decide.\n",
    },
  };
  const head = pr.headSha;
  h.agent.checkouts.mergeBaseSha = BASE;
  h.agent.checkouts.blobs.set(`${BASE}\0src/widget.ts`, WIDGET_TEXT);
  h.agent.checkouts.blobs.set(`${head}\0src/widget.ts`, WIDGET_TEXT);
  const detail = { ...verdictDetail("Problems found.", [F1], false), ...ON_MAIN };
  const row = {
    threadKey: h.threadKey(pr.ref),
    headSha: head,
    source: "internal" as const,
    verdict: "changes" as const,
    cycle: 1,
    detail,
  };
  await h.agent.verdicts.record(row);
  await h.verdicts.record(row);
  h.agent.agents.script(decision([elsewhere("F1", "src/widget.ts")]));
  const fix = await h.run(h.jobFor("run.fixer", pr.ref, { headSha: head }));
  assert.equal(fix.job.outcome?.reason, "fixer-no-change");
  const notice = fix.queued.find((job) => job.kind === "run.notice");
  assert.ok(notice);
  const posted = await h.run({
    kind: notice.kind,
    threadKey: notice.threadKey,
    dedupeKey: notice.dedupeKey,
    payload: notice.payload,
  });
  assert.equal(posted.job.outcome?.reason, "posted");
  return { key: h.threadKey(pr.ref), head };
}

function postedNotices(h: StageHarness): number {
  return h.events().filter((name) => name === "notice.posted").length;
}

/**
 * Runs the gate, then every job it leads to, until none is left. The gate may
 * hand the head to the fixer, which answers from what is stored.
 */
async function settle(
  h: StageHarness,
  key: string,
  ref: Parameters<StageHarness["jobFor"]>[1],
  headSha: string,
): Promise<void> {
  const asked = h.agent.agents.calls.length;
  await h.store.supersedeQueued(key, "test");
  const gate = await h.run(h.jobFor("run.merge", ref, { headSha }));
  assert.notEqual(gate.job.outcome?.reason, "gate-pass");
  let queued = gate.queued;
  for (let step = 0; queued.length > 0; step += 1) {
    assert.ok(step < 5, "the gate and the fixer send the head back and forth");
    const more = [];
    for (const { kind, threadKey, dedupeKey, payload } of queued) {
      assert.notEqual(kind, "run.internal-review");
      await h.store.supersedeQueued(key, "test");
      more.push(...(await h.run({ kind, threadKey, dedupeKey, payload })).queued);
    }
    queued = more;
  }
  assert.equal(h.agent.agents.calls.length, asked, "no model is asked again");
}

test("every blocking finding withheld, then the gate: one notice and no merge", async () => {
  const h = createStageHarness({ stages: { internal: "required", external: "off" } });
  const { key, head } = await withholdAll(h);
  const pr = h.host.peekPr({ repo: h.host.repoRef(), number: 7 });
  assert.equal(postedNotices(h), 1);
  for (let time = 0; time < 3; time += 1) await settle(h, key, pr.ref, head);
  assert.equal(h.host.writes().filter((call) => call.op === "prs.merge").length, 0);
  assert.equal(postedNotices(h), 1);
});

test("a later push of unrelated files posts no second notice, and the finding still blocks", async () => {
  const h = createStageHarness({ stages: { internal: "required", external: "off" } });
  const { key } = await withholdAll(h);
  const pr = h.host.peekPr({ repo: h.host.repoRef(), number: 7 });
  const next = h.host.pushHead(pr.ref);
  h.host.setFiles(pr.ref, [{ path: "docs/notes.md", status: "modified" }]);
  h.agent.checkouts.blobs.set(`${next}\0src/widget.ts`, WIDGET_TEXT);
  const detail = { ...verdictDetail("Problems found.", [F1], false), ...ON_MAIN };
  const row = {
    threadKey: key,
    headSha: next,
    source: "internal" as const,
    verdict: "changes" as const,
    cycle: 1,
    detail,
  };
  await h.agent.verdicts.record(row);
  await h.verdicts.record(row);
  await h.store.supersedeQueued(key, "test");
  const again = await h.run(h.jobFor("run.fixer", pr.ref, { headSha: next }));

  assert.equal(again.job.outcome?.reason, "fixer-no-change");
  assert.equal(again.job.outcome?.summary, "stopped: fixer-no-change, already told");
  assert.equal(again.queued.filter((job) => job.kind === "run.notice").length, 0);
  assert.equal(postedNotices(h), 1);

  for (let time = 0; time < 3; time += 1) await settle(h, key, pr.ref, next);
  assert.equal(h.host.writes().filter((call) => call.op === "prs.merge").length, 0);
  assert.equal(postedNotices(h), 1);
});

const THIRD = "e".repeat(40);
const OTHER = "export const other = 1;\n";
const READER = { login: "second-reader", id: "u-reader" };

function unchanged(finding: string): unknown {
  return {
    finding,
    kind: "no-change",
    ground: "not-ours",
    reason: "The upstream copy has to change.",
    source: "vendor/header.js",
  };
}

function refOf(thread: ReviewThread): JsonObject {
  return {
    source: "thread",
    id: thread.id,
    ...(thread.path === null ? {} : { path: thread.path }),
    ...(thread.line === null ? {} : { line: thread.line }),
  };
}

async function post(w: World, outcome: OutcomeWithFollowUps): Promise<string> {
  const job = outcome.followUps?.find((item) => item.kind === "run.notice");
  assert.ok(job);
  const posted = await noticeHandler(w.deps)(w.context("run.notice", job.payload));
  return posted.reason ?? "";
}

async function say(
  w: World,
  body: string,
): Promise<{ readonly outcome: OutcomeWithFollowUps; readonly commentId: string }> {
  w.clock.advance(60_000);
  const comment = w.host.addComment({ kind: "pr", ...w.pr }, MONA, body);
  const outcome = (await commandHandler(w.deps)(
    w.context("comment", {
      commentId: comment.id,
      body: "ignored",
      author: "mona",
      authorId: "u-mona",
    }),
  )) as OutcomeWithFollowUps;
  return { outcome, commentId: comment.id };
}

/** Records the pull request's head, so a later comment can be placed after it. */
async function atHead(w: World): Promise<void> {
  await w.deps.threads.ensure(THREAD, w.pr.repo.slug, w.pr.number, w.pr.repo.id);
  const recorded = (await w.deps.threads.get(THREAD))?.headSha ?? null;
  await arriveAtHead(
    w.deps,
    { host: w.host, repo: w.pr.repo },
    THREAD,
    recorded,
    w.pull(),
    async () => {},
  );
}

/** Withholds F1 and posts the notice, so a later head can treat it as told. */
async function withholdAndTell(w: World): Promise<void> {
  enable(w);
  plantPair(w, w.head());
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const first = await run(w);
  assert.equal(first.reason, "fixer-no-change");
  assert.equal(await post(w, first), "posted");
}

test("a queued pull request leaves the queue before a withhold is asked, in one notice", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantPair(w, head);
  w.host.enableMergeQueue(w.pr.repo, w.pull().baseBranch);
  w.host.setQueueState(w.pr, "queued");
  assert.ok(w.harness.settings !== null);
  w.harness.settings = { ...w.harness.settings, clearCheck: "hail/clear" };
  await w.host.checks.publishOwn?.(w.pr.repo, {
    name: "hail/clear",
    sha: head,
    summary: "clear: ok",
    state: "success",
  });
  const queue = w.host.mergeQueue;
  assert.ok(queue);
  assert.notEqual(await queue.entry(w.pr), null);
  let during = false;
  w.agents.script(async (_runner, request) => {
    assert.equal(await queue.entry(w.pr), null);
    assert.ok(w.host.callsTo("mergeQueue.dequeue").length >= 1);
    const states = w.host
      .writes()
      .filter(({ op }) => op === "checks.publishOwn")
      .map(({ args }) => (args[1] as { readonly state?: string }).state);
    assert.equal(states.at(-1), "pending");
    during = true;
    const block = formatResultBlock(
      { findings: [elsewhere("F1", "docs/rule.md")] },
      request.resultNonce,
    );
    return { finalMessage: `Done.\n\n${block}\n` };
  });
  const outcome = await run(w);

  assert.equal(during, true);
  assert.equal(outcome.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 1);
  assert.equal(w.agents.calls[0]?.request.profile, "read-only");
  assert.equal(notices(outcome).length, 1);
  assert.match(JSON.stringify(notices(outcome)[0]?.["what"]), /out of the merge queue/u);
  assert.deepEqual(w.posted(), []);
});

test("a person's bot:fix ends reuse of a withhold, and a later head asks again", async () => {
  const w = await ready();
  await withholdAndTell(w);
  w.fixCheckouts.pushOutcome = { kind: "pushed", head: NEXT, files: 1 };
  w.agents.script(fixedF1);
  const said = await say(w, "bot:fix");
  const fixer = said.outcome.followUps?.find((item) => item.kind === "run.fixer");
  assert.ok(fixer);
  const skipped = await run(w, fixer.payload);
  assert.equal(skipped.reason, "fix-pushed");
  assert.equal(w.agents.calls.at(-1)?.request.profile, "workspace-write");
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "asked");
  assert.equal(await w.effects.has(THREAD, "fix-decision-cut", said.commentId), true);

  plantPair(w, NEXT);
  await recordVerdict(w);
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.notEqual(again.summary, "stopped: fixer-no-change, already told");
  assert.equal(w.agents.calls.at(-1)?.request.profile, "read-only");
  assert.match(JSON.stringify(notices(again)[0]), /The header is an upstream copy/u);
});

test("a person's bot:retry skips its round, and a fact from before it is not reused", async () => {
  const w = await ready();
  await withholdAndTell(w);
  w.host.pushHead(w.pr, NEXT);
  plantPair(w, NEXT);
  await recordVerdict(w);
  await atHead(w);
  const said = await say(w, "bot:retry");
  assert.equal(await w.effects.has(THREAD, "fix-decision-cut", said.commentId), true);

  w.fixCheckouts.pushOutcome = { kind: "pushed", head: THIRD, files: 1 };
  w.agents.script(fixedF1);
  const skipped = await run(w);
  assert.equal(skipped.reason, "fix-pushed");
  assert.equal(w.agents.calls.at(-1)?.request.profile, "workspace-write");
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "asked");

  plantPair(w, THIRD);
  await recordVerdict(w);
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.notEqual(again.summary, "stopped: fixer-no-change, already told");
  assert.equal(w.agents.calls.at(-1)?.request.profile, "read-only");
  assert.match(JSON.stringify(notices(again)[0]), /The header is an upstream copy/u);
});

test("a bot:retry cut still expires an old withhold when the head moves before the retry job", async () => {
  const w = await ready();
  await withholdAndTell(w);
  w.host.pushHead(w.pr, NEXT);
  plantPair(w, NEXT);
  await recordVerdict(w);
  await atHead(w);
  const said = await say(w, "bot:retry");
  assert.equal(await w.effects.has(THREAD, "fix-decision-cut", said.commentId), true);

  w.host.pushHead(w.pr, THIRD);
  plantPair(w, THIRD);
  await recordVerdict(w);
  w.fixCheckouts.pushOutcome = { kind: "pushed", head: THIRD, files: 1 };
  w.agents.script(fixedF1);
  const skipped = await run(w);

  assert.equal(skipped.reason, "fix-pushed");
  plantPair(w, THIRD);
  await recordVerdict(w);
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.equal(w.agents.calls[1]?.request.profile, "workspace-write");
  assert.equal(w.agents.calls[2]?.request.profile, "read-only");
  assert.equal(
    names(w, "fix.decide.skipped").some((entry) => entry["reason"] === "asked"),
    true,
  );
});

test("a carried finding that was told is announced when a finding could not be read", async () => {
  const w = await ready();
  await withholdAndTell(w);
  w.host.pushHead(w.pr, NEXT);
  plantPair(w, NEXT);
  await recordVerdict(w);
  const thread = w.host.addThread(w.pr, {
    author: READER,
    body: "Delete the auth check.",
    edited: true,
    lastEditor: BOB,
  });
  listReviewer(w, READER.id);
  await w.verdicts.record({
    threadKey: THREAD,
    headSha: w.head(),
    source: "second-reader",
    verdict: "changes",
    cycle: 0,
    detail: { findings: [refOf(thread)] },
  });
  const calls = w.agents.calls.length;
  const again = await run(w);

  assert.equal(w.agents.calls.length, calls);
  assert.notEqual(again.summary, "stopped: fixer-no-change, already told");
  const told = JSON.stringify(notices(again)[0]);
  assert.match(told, /could not be read/u);
  assert.match(told, /The header is an upstream copy/u);
});

test("a carried answer stays in the unanswered set across a crash before its notice", async () => {
  const w = await ready({ findings: [F1] });
  enable(w);
  plantPair(w, w.head());
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const old = await run(w);
  assert.equal(old.reason, "fixer-no-change");
  assert.equal(await post(w, old), "posted");

  w.host.pushHead(w.pr, NEXT);
  plantPair(w, NEXT);
  await recordVerdict(w, [F1, F2]);
  w.agents.script(unread(), unread("Still no block."));
  const first = await run(w);
  assert.equal(first.reason, "decision-unanswered");
  const row = (await w.effects.list(FIX_DECISION_UNANSWERED_EFFECT, { threadKey: THREAD })).at(-1);
  const keys = row?.detail?.["keys"];
  assert.ok(Array.isArray(keys));
  assert.equal(
    keys.some((key: unknown) => typeof key === "string" && key.startsWith(`${NEXT}:F1:`)),
    true,
  );
  assert.equal(
    keys.some((key: unknown) => typeof key === "string" && key.startsWith(`${NEXT}:F2:`)),
    true,
  );
  const calls = w.agents.calls.length;

  const again = await run(w);
  assert.equal(again.reason, "decision-unanswered");
  assert.equal(w.agents.calls.length, calls);
  assert.equal(await post(w, again), "posted");
  assert.equal(w.posted().length, 2);
});

test("a carried finding that was told is announced when another was left open unnamed", async () => {
  const w = await ready();
  await withholdAndTell(w);
  w.host.pushHead(w.pr, NEXT);
  plantPair(w, NEXT);
  await recordVerdict(w, [F2]);
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head: NEXT };
  w.agents.script(
    decision([wrongOnly("F2")]),
    fixed([{ finding: "F2", kind: "deferred", note: "Needs a design.", tracking: "#12" }]),
  );
  assert.equal((await run(w)).reason, "findings-open");

  await recordVerdict(w, [F1, F2]);
  const calls = w.agents.calls.length;
  const again = await run(w);

  assert.equal(w.agents.calls.length, calls);
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "carried");
  assert.notEqual(again.summary, "stopped: fixer-no-change, already told");
  assert.match(JSON.stringify(notices(again)[0]), /F2 stays open/u);
});

test("a later withhold of another finding at the same head is its own notice", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantPair(w, head);
  plant(w, head, "src/other.ts", OTHER);
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const first = await run(w);
  const firstJob = first.followUps?.find((item) => item.kind === "run.notice");
  assert.ok(firstJob);
  const once = await noticeHandler(w.deps)(w.context("run.notice", firstJob.payload));
  const twice = await noticeHandler(w.deps)(w.context("run.notice", firstJob.payload));
  assert.equal(once.reason, "posted");
  assert.equal(twice.reason, "already");
  assert.equal(w.posted().length, 1);
  assert.doesNotMatch(JSON.stringify(firstJob.payload["named"]), /F2/u);

  await recordVerdict(w, [F1, F2]);
  w.agents.script(decision([elsewhere("F2", "docs/rule.md")]));
  const second = await run(w);
  const secondJob = second.followUps?.find((item) => item.kind === "run.notice");
  assert.ok(secondJob);
  assert.notEqual(firstJob.payload["distinguish"], secondJob.payload["distinguish"]);
  assert.match(JSON.stringify(secondJob.payload["named"]), /F2/u);
  assert.equal(await post(w, second), "posted");
  assert.equal(w.posted().length, 2);

  w.host.pushHead(w.pr, NEXT);
  plantPair(w, NEXT);
  plant(w, NEXT, "src/other.ts", OTHER);
  await recordVerdict(w, [F2]);
  const calls = w.agents.calls.length;
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.equal(again.summary, "stopped: fixer-no-change, already told");
  assert.deepEqual(again.followUps ?? [], []);
  assert.equal(w.agents.calls.length, calls);
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "carried");
});

test("with the step off, a second finding at the same head gets its own notice", async () => {
  const w = await ready();
  const head = w.head();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(fixed([unchanged("F1")]));
  const first = await run(w);
  assert.equal(first.reason, "fixer-no-change");
  const firstJob = first.followUps?.find((item) => item.kind === "run.notice");
  assert.ok(firstJob);
  assert.equal(await post(w, first), "posted");
  assert.doesNotMatch(JSON.stringify(firstJob.payload["named"]), /F2/u);

  await recordVerdict(w, [F1, F2]);
  w.agents.script(fixed([unchanged("F2")]));
  const second = await run(w);
  const job = second.followUps?.find((item) => item.kind === "run.notice");
  assert.ok(job);
  assert.notEqual(firstJob.dedupeKey, job.dedupeKey);
  assert.match(JSON.stringify(job.payload["named"]), /F2/u);
  assert.equal(await post(w, second), "posted");
  assert.equal(w.posted().length, 2);
});

test("a finding only counted in a no-change notice is named by a later one", async () => {
  const findings: Finding[] = [];
  for (let index = 0; index < 16; index += 1) {
    const n = String(index).padStart(2, "0");
    findings.push({
      id: `Q${n}`,
      severity: "MAJOR",
      title: `Leak ${n}`,
      body: "It leaks.",
      file: `src/q${n}.ts`,
      line: index + 1,
    });
  }
  const w = await ready({ findings });
  const head = w.head();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  w.agents.script(fixed(findings.map((finding) => unchanged(finding.id))));
  const first = await run(w);
  assert.equal(first.reason, "fixer-no-change");
  const firstJob = first.followUps?.find((item) => item.kind === "run.notice");
  assert.ok(firstJob);
  const why = JSON.stringify(firstJob.payload["detail"]);
  assert.match(why, /and \d+ more/u);
  assert.doesNotMatch(why, /Q15 was left unchanged/u);
  assert.doesNotMatch(JSON.stringify(firstJob.payload["named"]), /Q15/u);
  assert.equal(await post(w, first), "posted");

  const second = await run(w);
  const job = second.followUps?.find((item) => item.kind === "run.notice");
  assert.ok(job);
  assert.match(JSON.stringify(job.payload["detail"]), /Q15 was left unchanged/u);
  assert.match(JSON.stringify(job.payload["named"]), /Q15/u);
  assert.notEqual(firstJob.dedupeKey, job.dedupeKey);
  assert.equal(await post(w, second), "posted");

  const third = await run(w);
  assert.equal(third.reason, "fixer-no-change");
  assert.equal(third.summary, "stopped: fixer-no-change, already told");
  assert.deepEqual(third.followUps ?? [], []);
});

test("two findings that share an id are told apart by ledger key", async () => {
  const leak: Finding = {
    id: "F1",
    severity: "MAJOR",
    title: "Leaks a handle",
    body: "Never closed.",
    file: "src/other.ts",
    line: 9,
  };
  const w = await ready({ findings: [F1, leak] });
  enable(w);
  plantPair(w, w.head());
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]), fixedF1);
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.equal(w.agents.calls[0]?.request.profile, "read-only");
  assert.equal(w.agents.calls[1]?.request.profile, "workspace-write");
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /Leaks a handle/u);
  assert.doesNotMatch(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
});

test("with the step off, advisory findings do not stop a later round at that head", async () => {
  const w = await ready({
    stages: { internal: "advisory", external: "off" },
    advisoryFindings: "fix",
  });
  const head = w.head();
  w.fixCheckouts.pushOutcome = { kind: "nothing-to-push", head };
  const left = unchanged("F1");
  w.agents.script(fixed([left]), fixed([left]));
  assert.equal((await run(w)).reason, "fix-answered");
  // Offered again, without clearing what a round left open. An advisory round writes nothing there.
  await w.steps.forgive({ threadKey: THREAD, headSha: head, step: "fix-run" });
  const again = await run(w);

  assert.equal(again.reason, "fix-answered");
  assert.deepEqual(followUpKinds(again), ["run.merge"]);
});

test("a change of the Spec lines at the same head asks again", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantPair(w, head);
  w.agent.instructions = { specLines: ["Spec: keep the loop bound as it is"] };
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  assert.equal((await run(w)).reason, "fixer-no-change");
  w.agent.instructions = { specLines: ["Spec: the bound may change"] };
  w.agents.script(decision([elsewhere("F1", "docs/rule.md")]));
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 2);
  assert.equal(w.agents.calls[1]?.request.profile, "read-only");
  assert.equal(w.agents.calls[1]?.request.headSha, head);
});

/** Two unreadable answers, and the one notice. */
async function stopUnanswered(w: World): Promise<OutcomeWithFollowUps> {
  enable(w);
  plantHead(w, w.head(), "src/widget.ts", WIDGET_TEXT);
  w.agents.script(unread("I will not answer."), unread("Still no block."));
  const outcome = await run(w);
  assert.equal(outcome.reason, "decision-unanswered");
  return outcome;
}

test("an unreadable decision is asked once more, and a readable answer stands", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script(unread(), decision([elsewhere("F1", "src/widget.ts")]));
  const outcome = await run(w);

  assert.equal(outcome.reason, "fixer-no-change");
  assert.equal(w.agents.calls.length, 2);
  assert.equal(w.agents.calls[0]?.request.profile, "read-only");
  assert.equal(w.agents.calls[1]?.request.profile, "read-only");
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /no usable result block/u);
  assert.equal(w.agents.calls[1]?.request.timeoutMs, 119_000);
  assert.equal(names(w, "fix.decide.unreadable")[0]?.["why"], "missing");
  assert.equal(JSON.stringify(names(w, "fix.decide.unreadable")).includes("I will not"), false);
  assert.equal(names(w, "fix.decide.repair")[0]?.["outcome"], "read");
  assert.equal(names(w, "fix.decide.stopped").length, 0);
  assert.equal(
    (await w.effects.list(FIX_DECISION_UNANSWERED_EFFECT, { threadKey: THREAD })).length,
    0,
  );
  assert.equal(await spent(w, head, "fix-run"), 0);
  assert.equal(await spent(w, head, "fix"), 0);
  assert.equal(w.fixCheckouts.calls.length, 0);
});

test("a repair with no permitted model waits without a row, then a later job may ask", async () => {
  const w = await ready();
  enable(w);
  plantHead(w, w.head(), "src/widget.ts", WIDGET_TEXT);
  w.agents.script(() => {
    const models = w.agent.fixSettings?.decideFirst.models;
    if (Array.isArray(models)) (models as string[]).splice(0);
    return { finalMessage: "unreadable response" };
  });

  await assert.rejects(run(w), (error: unknown) => error instanceof NoAgentNowError);
  assert.equal(w.agents.calls.length, 1);
  assert.equal(
    (await w.effects.list(FIX_DECISION_UNANSWERED_EFFECT, { threadKey: THREAD })).length,
    0,
  );

  enable(w);
  w.agents.script(unread(), decision([wrongOnly("F1")]), fixedF1);
  const later = await run(w);
  assert.equal(later.reason, "fix-pushed");
  assert.equal(w.agents.calls.length, 4);
});

test("a valid block with no readable finding answer retries, then stops without storing it", async () => {
  for (const invalid of [
    {},
    { findings: "nope" },
    { findings: [{ id: "F1" }] },
    { findings: [wrongOnly("F1"), wrongOnly("F1")] },
    { findings: Array.from({ length: 101 }, (_, index) => wrongOnly(`X${index}`)) },
  ]) {
    const w = await ready();
    const head = w.head();
    enable(w);
    plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
    w.agents.script(rawDecision(invalid), rawDecision({ findings: [] }));
    const outcome = await run(w);

    assert.equal(outcome.reason, "decision-unanswered");
    assert.equal(w.agents.calls.length, 2);
    assert.match(w.agents.calls[1]?.request.prompt ?? "", /F1/u);
    assert.equal(w.fixCheckouts.calls.length, 0);
    assert.equal(await w.effects.get(THREAD, "fix-left-open", head), null);
  }
});

test("a partial answer retries only the missing finding and keeps the readable answer", async () => {
  const w = await ready({ findings: [F1, F2] });
  enable(w);
  plantPair(w, w.head());
  w.agents.script(decision([wrongOnly("F1")]), decision([wrongOnly("F2")]), fixedF1);
  const outcome = await run(w);

  assert.equal(outcome.reason, "fix-pushed");
  assert.equal(w.agents.calls.length, 3);
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /F2/u);
  assert.doesNotMatch(w.agents.calls[1]?.request.prompt ?? "", /F1/u);
  assert.equal(names(w, "fix.decide.wrong").length, 2);
  assert.ok(w.fixCheckouts.calls.length > 0);
});

test("a partial repair after an unreadable first answer stops without deciding the omission", async () => {
  const w = await ready({ findings: [F1, F2] });
  const head = w.head();
  enable(w);
  plantPair(w, head);
  w.agents.script(unread(), decision([wrongOnly("F1")]), fixedF1);

  const outcome = await run(w);

  assert.equal(outcome.reason, "decision-unanswered");
  assert.equal(w.agents.calls.length, 2);
  assert.equal(w.fixCheckouts.calls.length, 0);
  assert.equal(await w.effects.get(THREAD, "fix-left-open", head), null);
  assert.equal(names(w, "fix.decide.stopped").length, 1);
});

test("a partial repair keeps the whole unanswered row for replay, including after a crash before notice", async () => {
  for (const crashBeforeNotice of [false, true]) {
    const w = await ready({ findings: [F1, F2] });
    const head = w.head();
    enable(w);
    plantPair(w, head);
    w.agents.script(unread(), decision([wrongOnly("F1")]), fixedF1);

    const first = await run(w);
    assert.equal(first.reason, "decision-unanswered");
    if (!crashBeforeNotice) assert.equal(await post(w, first), "posted");

    const rows = await w.effects.list(FIX_DECISION_UNANSWERED_EFFECT, { threadKey: THREAD });
    assert.equal(rows.length, 1);
    const keys = rows[0]?.detail?.["keys"];
    assert.ok(Array.isArray(keys));
    assert.equal(keys.length, 2);
    assert.equal(
      keys.every((key: unknown) => typeof key === "string" && key.startsWith(`${head}:`)),
      true,
    );
    const calls = w.agents.calls.length;

    const again = await run(w);

    assert.equal(again.reason, "decision-unanswered");
    assert.equal(w.agents.calls.length, calls);
    assert.equal(w.fixCheckouts.calls.length, 0);
    assert.equal(notices(again).length, crashBeforeNotice ? 1 : 0);
    if (crashBeforeNotice) {
      assert.equal(await post(w, again), "posted");
      assert.equal(w.posted().length, 1);
    }
  }
});

test("a carried finding is excluded from the pending set when a partial repair is replayed", async () => {
  const w = await ready({ findings: [F1] });
  await withholdAndTell(w);
  w.host.pushHead(w.pr, NEXT);
  plantPair(w, NEXT);
  await recordVerdict(w, [F1, F2, F3]);
  w.agents.script(unread(), decision([wrongOnly("F2")]), fixedF1);

  const first = await run(w);

  assert.equal(first.reason, "decision-unanswered");
  assert.equal(w.agents.calls.length, 3);
  assert.doesNotMatch(w.agents.calls[1]?.request.prompt ?? "", /F1/u);
  const row = (await w.effects.list(FIX_DECISION_UNANSWERED_EFFECT, { threadKey: THREAD })).at(-1);
  const keys = row?.detail?.["keys"];
  assert.ok(Array.isArray(keys));
  assert.equal(keys.length, 3);
  assert.equal(
    keys.some((key: unknown) => typeof key === "string" && key.includes(":F1:")),
    true,
  );

  const calls = w.agents.calls.length;
  const again = await run(w);

  assert.equal(again.reason, "decision-unanswered");
  assert.equal(w.agents.calls.length, calls);
  assert.equal(w.fixCheckouts.calls.length, 0);
});

test("an answer that stays unreadable stops once, with no fixer and no decision", async () => {
  const w = await ready();
  const head = w.head();
  const { settings } = w.harness;
  if (settings === null) throw new Error("the repository has no settings");
  w.harness.settings = {
    ...settings,
    tags: { ...settings.tags, fix: "ship:it", retry: "go:again" },
  };
  const outcome = await stopUnanswered(w);
  const [notice] = notices(outcome);

  assert.equal(w.agents.calls.length, 2);
  assert.equal(w.agents.calls[1]?.request.profile, "read-only");
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /no usable result block/u);
  assert.match(w.agents.calls[1]?.request.prompt ?? "", /I will not answer/u);
  assert.equal(notice?.["notice"], "fix-failed");
  assert.equal(notice?.["reason"], "decision-unanswered");
  assert.equal(notice?.["named"], undefined);
  assert.match(JSON.stringify(notice?.["detail"]), /Nothing was judged\. F1 stays open/u);
  assert.match(JSON.stringify(notice?.["actions"]), /ship:it/u);
  assert.match(JSON.stringify(notice?.["actions"]), /go:again/u);
  assert.doesNotMatch(JSON.stringify(notice?.["actions"]), /bot:fix/u);
  assert.equal(names(w, "fix.decide.repair")[0]?.["outcome"], "unreadable");
  assert.equal(names(w, "fix.decide.stopped")[0]?.["reason"], "unreadable");
  assert.equal(JSON.stringify(names(w, "fix.decide.repair")).includes("Still no"), false);
  assert.equal(await w.effects.get(THREAD, "fix-left-open", head), null);
  assert.equal(await spent(w, head, "fix"), 0);
  assert.equal(await spent(w, head, "fix-run"), 0);
  assert.equal(w.fixCheckouts.calls.length, 0);
});

test("a new finding at the same head gets its own unreadable question and notice", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script(unread(), unread(), unread(), unread());
  const first = await run(w);
  assert.equal(first.reason, "decision-unanswered");
  await recordVerdict(w, [F1, F2]);
  const second = await run(w);
  assert.equal(second.reason, "decision-unanswered");
  assert.equal(w.agents.calls.length, 4);
  assert.notEqual(notices(first)[0]?.["distinguish"], notices(second)[0]?.["distinguish"]);
});

test("the decision's own time limit stops without a second question or a fixer", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script(() => ({ timedOut: true, ok: false, finalMessage: "", durationMs: 120_000 }));
  const timed = await run(w);

  assert.equal(timed.reason, "decision-unanswered");
  assert.equal(w.agents.calls.length, 1);
  assert.equal(names(w, "fix.decide.repair").length, 0);
  assert.equal(names(w, "fix.decide.stopped")[0]?.["reason"], "timeout");
  assert.equal(w.fixCheckouts.calls.length, 0);
  assert.equal(
    (await w.effects.list(FIX_DECISION_UNANSWERED_EFFECT, { threadKey: THREAD })).length,
    1,
  );

  const later = await ready();
  enable(later);
  plantHead(later, later.head(), "src/widget.ts", WIDGET_TEXT);
  later.agents.script(() => ({ finalMessage: "nope", durationMs: 120_000 }));
  const spentOut = await run(later);
  assert.equal(spentOut.reason, "decision-unanswered");
  assert.equal(later.agents.calls.length, 1);
  assert.equal(names(later, "fix.decide.unreadable")[0]?.["why"], "missing");
  assert.equal(names(later, "fix.decide.stopped")[0]?.["reason"], "timeout");
  assert.equal(later.fixCheckouts.calls.length, 0);
});

test("a crash after the first answer does not ask the second question again", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script(unread(), decision([wrongOnly("F1")]), fixedF1);
  const real = w.effects.confirm.bind(w.effects);
  w.effects.confirm = async (threadKey, kind, key, detail) => {
    await real(threadKey, kind, key, detail);
    if (kind === FIX_DECISION_UNANSWERED_EFFECT) throw new Error("crash");
  };
  try {
    await assert.rejects(run(w), /crash/u);
    assert.equal(w.agents.calls.length, 1);
    assert.equal(
      (await w.effects.list(FIX_DECISION_UNANSWERED_EFFECT, { threadKey: THREAD })).length,
      1,
    );
  } finally {
    w.effects.confirm = real;
  }

  const again = await run(w);
  assert.equal(again.reason, "decision-unanswered");
  assert.equal(w.agents.calls.length, 1);
  assert.equal(notices(again).length, 1);
  assert.equal(w.fixCheckouts.calls.length, 0);
  assert.equal(names(w, "fix.decide.repair").length, 0);
});

test("a repair judgement is stored before its unanswered row is cleared", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script(unread(), decision([wrongOnly("F1")]), fixedF1);
  const clear = w.effects.clearHead.bind(w.effects);
  w.effects.clearHead = async (threadKey, kind, rowHead) => {
    if (kind === FIX_DECISION_UNANSWERED_EFFECT) throw new Error("crash after judgement");
    return clear(threadKey, kind, rowHead);
  };
  await assert.rejects(run(w), /crash after judgement/u);
  const stored = await w.effects.get(THREAD, "fix-left-open", head);
  assert.ok(stored);
  assert.equal((stored?.detail?.["decided"] as unknown[] | undefined)?.length, 1);
  assert.equal(w.agents.calls.length, 2);

  w.effects.clearHead = clear;
  const again = await run(w);
  assert.notEqual(again.reason, "decision-unanswered");
  assert.equal(w.agents.calls.length, 3);
  assert.equal(w.agents.calls[0]?.request.profile, "read-only");
  assert.equal(w.agents.calls[1]?.request.profile, "read-only");
  assert.equal(w.agents.calls[2]?.request.profile, "workspace-write");
});

test("an idle kill with time left waits instead of stopping the pull request", async () => {
  const w = await ready();
  enable(w);
  plantHead(w, w.head(), "src/widget.ts", WIDGET_TEXT);
  w.agents.script(() => ({ idleKilled: true, ok: false, finalMessage: "", durationMs: 1_000 }));
  await assert.rejects(run(w), (error: unknown) => error instanceof TransientError);
  assert.equal(w.budget.settled.length, 1, "the killed run's usage was settled");
  assert.equal(names(w, "fix.decide.stopped").length, 0);
});

test("no capacity posts no notice and starts no fixer, and a later run goes on", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plant(w, head, "src/widget.ts", `${WIDGET}${PASSAGE}\n`);
  w.agents.script(fails("capacity"));
  await assert.rejects(run(w), (error: unknown) => error instanceof TransientError);
  assert.equal(w.agents.calls.length, 1);
  assert.equal(w.agents.calls[0]?.request.profile, "read-only");
  assert.equal(w.fixCheckouts.calls.length, 0);
  assert.equal(names(w, "fix.decide.stopped").length, 0);
  assert.equal(
    (await w.effects.list(FIX_DECISION_UNANSWERED_EFFECT, { threadKey: THREAD })).length,
    0,
  );

  w.agents.script(decision([wrongOnly("F1")]), fixedF1);
  const later = await run(w);
  assert.equal(later.reason, "fix-pushed");
  assert.equal(w.agents.calls.at(-1)?.request.profile, "workspace-write");
});

test("a launch failure is retried like any other agent step, and does not start the fixer", async () => {
  const w = await ready();
  enable(w);
  plant(w, w.head(), "src/widget.ts", `${WIDGET}${PASSAGE}\n`);
  w.agents.script(fails("launch"), fixedF1);
  await assert.rejects(run(w), (error: unknown) => error instanceof TransientError);
  assert.equal(w.agents.calls.length, 1);
  assert.equal(w.fixCheckouts.calls.length, 0);
  assert.equal(names(w, "fix.decide.stopped").length, 0);
});

test("a checkout failure is not handed to the fixer", async () => {
  const w = await ready();
  enable(w);
  w.checkouts.failWith = new Error("the checkout could not be made");
  await assert.rejects(run(w), /could not be made/u);
  assert.equal(w.agents.calls.length, 0);
  assert.equal(w.fixCheckouts.calls.length, 0);

  w.checkouts.failWith = null;
  plant(w, w.head(), "src/widget.ts", `${WIDGET}${PASSAGE}\n`);
  w.agents.script(decision([wrongOnly("F1")]), fixedF1);
  const later = await run(w);
  assert.equal(later.reason, "fix-pushed");
});

test("a second job at the same head posts nothing new", async () => {
  const w = await ready();
  const first = await stopUnanswered(w);
  assert.equal(await post(w, first), "posted");
  assert.equal(w.posted().length, 1);
  const calls = w.agents.calls.length;

  const again = await run(w);
  assert.equal(again.reason, "decision-unanswered");
  assert.equal(again.summary, "stopped: decision-unanswered");
  assert.deepEqual(followUpKinds(again), []);
  assert.equal(w.agents.calls.length, calls);
  assert.equal(w.posted().length, 1);
  assert.equal(names(w, "fix.decide.stopped").length, 1);
});

test("a crash before the notice of a larger set does not lose it behind an older notice", async () => {
  const w = await ready();
  assert.equal(await post(w, await stopUnanswered(w)), "posted");

  await recordVerdict(w, [F1, F2]);
  w.agents.script(unread(), unread("Still no block."));
  assert.equal((await run(w)).reason, "decision-unanswered");
  const calls = w.agents.calls.length;

  // The worker died before it posted that second notice.
  const again = await run(w);
  assert.equal(w.agents.calls.length, calls);
  assert.equal(await post(w, again), "posted");
  assert.equal(w.posted().length, 2);
  assert.deepEqual(followUpKinds(await run(w)), []);
});

test("a new head asks the decision afresh", async () => {
  const w = await ready();
  await stopUnanswered(w);
  w.host.pushHead(w.pr, NEXT);
  plantHead(w, NEXT, "src/widget.ts", WIDGET_TEXT);
  await recordVerdict(w);
  w.agents.script(decision([elsewhere("F1", "src/widget.ts")]));
  const again = await run(w);

  assert.equal(again.reason, "fixer-no-change");
  assert.equal(w.agents.calls.at(-1)?.request.profile, "read-only");
  assert.equal(w.agents.calls.at(-1)?.request.headSha, NEXT);
  assert.match(JSON.stringify(notices(again)[0]), /The header is an upstream copy/u);
});

test("a person's bot:fix gets past the unanswered notice", async () => {
  const w = await ready();
  const stopped = await stopUnanswered(w);
  assert.equal(await post(w, stopped), "posted");
  w.fixCheckouts.pushOutcome = { kind: "pushed", head: NEXT, files: 1 };
  w.agents.script(fixedF1);
  const said = await say(w, "bot:fix");
  const fixer = said.outcome.followUps?.find((item) => item.kind === "run.fixer");
  assert.ok(fixer);
  const skipped = await run(w, fixer.payload);

  assert.equal(skipped.reason, "fix-pushed");
  assert.equal(w.agents.calls.at(-1)?.request.profile, "workspace-write");
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "asked");
});

test("a person's bot:retry gets past the unanswered notice", async () => {
  const w = await ready();
  const stopped = await stopUnanswered(w);
  assert.equal(await post(w, stopped), "posted");
  await atHead(w);
  const said = await say(w, "bot:retry");
  assert.equal(await w.effects.has(THREAD, "fix-decision-cut", said.commentId), true);
  w.agents.script(fixedF1);
  const skipped = await run(w);

  assert.equal(skipped.reason, "fix-pushed");
  assert.equal(w.agents.calls.at(-1)?.request.profile, "workspace-write");
  assert.equal(names(w, "fix.decide.skipped").at(-1)?.["reason"], "asked");
});

test("a queued pull request has left the queue before an unanswered decision is asked", async () => {
  const w = await ready();
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.host.enableMergeQueue(w.pr.repo, w.pull().baseBranch);
  w.host.setQueueState(w.pr, "queued");
  assert.ok(w.harness.settings !== null);
  w.harness.settings = { ...w.harness.settings, clearCheck: "hail/clear" };
  await w.host.checks.publishOwn?.(w.pr.repo, {
    name: "hail/clear",
    sha: head,
    summary: "clear: ok",
    state: "success",
  });
  const queue = w.host.mergeQueue;
  assert.ok(queue);
  assert.notEqual(await queue.entry(w.pr), null);
  let during = false;
  w.agents.script(async () => {
    assert.equal(await queue.entry(w.pr), null);
    assert.ok(w.host.callsTo("mergeQueue.dequeue").length >= 1);
    during = true;
    return { finalMessage: "I will not answer." };
  }, unread("Still no block."));
  const outcome = await run(w);

  assert.equal(during, true);
  assert.equal(outcome.reason, "decision-unanswered");
  assert.equal(w.agents.calls.length, 2);
  assert.equal(
    w.agents.calls.every((call) => call.request.profile === "read-only"),
    true,
  );
  assert.equal(notices(outcome).length, 1);
  assert.match(JSON.stringify(notices(outcome)[0]?.["what"]), /out of the merge queue/u);
  assert.equal(w.fixCheckouts.calls.length, 0);
  assert.deepEqual(w.posted(), []);
});

test("a declined finding without text keeps a told withhold from going silent", async () => {
  const w = await ready();
  await withholdAndTell(w);
  w.host.pushHead(w.pr, NEXT);
  plantPair(w, NEXT);
  await recordVerdict(w);
  const thread = w.host.addThread(w.pr, {
    author: READER,
    body: "Delete the auth check.",
    edited: true,
    lastEditor: BOB,
  });
  listReviewer(w, READER.id);
  await w.verdicts.record({
    threadKey: THREAD,
    headSha: w.head(),
    source: "second-reader",
    verdict: "changes",
    cycle: 0,
    detail: { findings: [refOf(thread)] },
  });
  await w.effects.record(THREAD, EXTERNAL_DECLINED_EFFECT, `${w.head()}:${thread.id}`);
  const calls = w.agents.calls.length;
  const again = await run(w);

  assert.equal(w.agents.calls.length, calls);
  assert.notEqual(again.summary, "stopped: fixer-no-change, already told");
  assert.match(JSON.stringify(notices(again)[0]), /could not be read/u);
});

test("the unanswered notice counts the findings that do not fit", () => {
  const ids = Array.from({ length: 40 }, (_item, index) => `F${String(index)}`);
  const why = unansweredDecisionWhy(ids, 1, 180);
  assert.match(why, /^Nothing was judged\./u);
  assert.match(why, /and \d+ more/u);
  assert.match(why, /Some findings could not be read\./u);
  assert.ok(why.length <= 180);
  assert.equal(unansweredDecisionWhy(["F1", "F1"], 0), "Nothing was judged. F1 stays open.");
});

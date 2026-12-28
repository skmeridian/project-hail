/**
 * The read-only decision in front of the fixer, through the fake agent and the
 * fake host git. The setting is off unless a test turns it on.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { JsonObject } from "../../../src/core/types.js";
import { createFixHandler } from "../../../src/pipeline/handlers/fix.js";
import { noticeHandler } from "../../../src/pipeline/handlers/notice.js";
import { diffHash } from "../../../src/pipeline/handlers/reviewedBase.js";
import type { NoncedRunRequest } from "../../../src/pipeline/handlers/ports.js";
import { formatResultBlock } from "../../../src/pipeline/protocol/parse.js";
import { verdictDetail } from "../../../src/pipeline/handlers/reviewPrompt.js";
import type { Finding } from "../../../src/pipeline/types.js";
import { ON_MAIN } from "../../fakes/reviewedBase.js";
import { MONA } from "./harness.js";
import { createStageHarness } from "./stageHarness.js";
import type { StageHarness } from "./stageHarness.js";
import { THREAD, answer, fails, followUpKinds, notices, world } from "./support.js";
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

test("a withheld finding is kept from the fixer, and the summary names it", async () => {
  const w = await ready({ findings: [F1, F2] });
  const head = w.head();
  enable(w);
  plantHead(w, head, "src/widget.ts", WIDGET_TEXT);
  w.agents.script(decision([elsewhere("F1", "src/widget.ts")]), fixedF2);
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
    decision([elsewhere("F1", "src/widget.ts")]),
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

test("a failed decision goes to the fixer and leaves its retries alone", async (t) => {
  const cases: readonly { readonly name: string; readonly step: ScriptedStep }[] = [
    { name: "capacity", step: fails("capacity") },
    { name: "launch", step: fails("launch") },
    { name: "timeout", step: () => ({ timedOut: true, ok: false, finalMessage: "" }) },
    { name: "unreadable", step: () => ({ finalMessage: "I will not answer." }) },
  ];
  for (const item of cases) {
    await t.test(item.name, async () => {
      const w = await ready();
      const head = w.head();
      enable(w);
      plant(w, head, "src/widget.ts", `${WIDGET}${PASSAGE}\n`);
      w.agents.script(item.step, fixedF1);
      const outcome = await run(w);

      assert.equal(outcome.reason, "fix-pushed");
      assert.equal(w.agents.calls.length, 2);
      assert.equal(w.agents.calls[0]?.request.profile, "read-only");
      assert.equal(w.agents.calls[1]?.request.profile, "workspace-write");
      assert.match(w.agents.calls[1]?.request.prompt ?? "", /Off by one/u);
      assert.equal(await spent(w, head, "fix-run"), 1);
      assert.equal(await spent(w, head, "fix"), 0);
      assert.equal(await w.effects.get(THREAD, "fix-left-open", head), null);
      assert.equal(names(w, "fix.decide.withheld").length, 0);
      assert.equal(names(w, "fix.decide.done").length, 0);
      const [skipped] = names(w, "fix.decide.skipped");
      assert.equal(skipped?.["reason"], item.name === "unreadable" ? "unreadable" : item.name);
    });
  }
});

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
  w.agents.script(decision([elsewhere("F1", "src/widget.ts")]), fixedF2);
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

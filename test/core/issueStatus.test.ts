import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { BUILD_ITEM_STATES } from "../../src/core/buildItems.js";
import { issueStatusOf } from "../../src/core/issueStatus.js";
import type { IssueFacts, IssueStatusState } from "../../src/core/issueStatus.js";

const NOW = new Date("2026-12-29T12:00:00.000Z");
const ago = (minutes: number): Date => new Date(NOW.getTime() - minutes * 60_000);
const LABELLED = ago(300);
const CHANGED = ago(20);

export const factsOf = (over: Partial<IssueFacts> = {}): IssueFacts => ({
  ...{
    forge: "main",
    repoId: "4711",
    repo: "octo-org/widgets",
    issue: 12,
    state: "waiting",
    reason: null,
  },
  ...{ optedAt: LABELLED, updatedAt: CHANGED, nextTryAt: null, questionAt: null },
  ...{ planNumber: 0, pullNumber: null, parentIssue: null, part: null, parts: [] },
  ...{ waitsFor: null, attempts: 0, round: 1, held: false, job: null, agent: null },
  hasBuildResult: false,
  ...over,
});
const job = (over: Partial<NonNullable<IssueFacts["job"]>> = {}): IssueFacts["job"] => ({
  ...{ claimed: false, since: ago(1), dueAt: ago(0), lastSign: null, waitReason: null },
  ...over,
});
const CLAIMED = job({ claimed: true, lastSign: ago(0) });
const say = (over: Partial<IssueFacts>) => issueStatusOf(factsOf(over), NOW);

describe("how an issue stands", () => {
  it("has one answer for every state of the row, with a look at work, one queued, and none", () => {
    const expected: Record<string, readonly IssueStatusState[]> = {
      waiting: ["queued", "queued", "queued"],
      planning: ["working", "queued", "queued"],
      question: ["needs-answer", "needs-answer", "needs-answer"],
      ready: ["queued", "queued", "queued"],
      split: ["split", "split", "split"],
      building: ["working", "queued", "queued"],
      opening: ["working", "queued", "queued"],
      open: ["pull-request-open", "pull-request-open", "pull-request-open"],
      stopped: ["stopped", "stopped", "stopped"],
      done: ["done", "done", "done"],
    };
    for (const state of BUILD_ITEM_STATES) {
      const got = [CLAIMED, job(), null].map((one) => say({ state, job: one, pullNumber: 4 }));
      assert.deepEqual(
        got.map((one) => one.state),
        expected[state],
        state,
      );
      assert.ok(
        got.every(({ unknown }) => unknown.length === 0),
        state,
      );
    }
  });

  it("asks for an answer or for an approval, with the word and the plan's number", () => {
    const asked = { state: "question", questionAt: ago(90) } as const;
    const question = say({ ...asked, reason: "build-question", planNumber: 1 });
    assert.deepEqual(
      [question.state, question.who, question.command, question.since],
      ["needs-answer", "maintainer", "bot:answer", ago(90)],
    );
    for (const reason of ["build-needs-approval", "build-plan-approval", "build-split-approval"]) {
      const first = say({ ...asked, reason, planNumber: 1 });
      assert.deepEqual([first.state, first.command], ["needs-approval", "bot:approve"]);
      assert.equal(say({ ...asked, reason, planNumber: 3 }).command, "bot:approve 3");
    }
    const own = { answer: "x:say", approve: "x:yes" };
    const facts = factsOf({ ...asked, reason: "build-plan-approval", planNumber: 2 });
    assert.equal(issueStatusOf(facts, NOW, own).command, "x:yes 2");
  });

  it("tells a place in the line from something that stands in the way", () => {
    assert.equal(say({ reason: "build-not-next" }).state, "queued");
    assert.deepEqual(say({ reason: "build-not-next" }).since, LABELLED);
    const room = say({ reason: "build-no-room", nextTryAt: ago(-5), job: CLAIMED });
    assert.deepEqual([room.state, room.who], ["waiting", "nobody"], "a look is no work on it");
    assert.deepEqual(say({ reason: "build-no-room", nextTryAt: ago(-5) }).nextLookAt, ago(-5));
  });

  it("shows a saved build result as next to open, and a ready plan in line", () => {
    const saved = say({
      state: "building",
      reason: "build-saved",
      hasBuildResult: true,
      job: CLAIMED,
    });
    assert.deepEqual(
      [saved.state, saved.cause, saved.doing],
      ["queued", "The build result is saved. Hail opens its pull request next.", null],
    );
    assert.equal(say({ state: "ready", reason: "build-ready" }).state, "queued");
  });

  it("names the part in front only while that is what it waits for", () => {
    const part = { parentIssue: 9, part: 2, waitsFor: 11 };
    const behind = say({ ...part, reason: "build-part-waiting" });
    assert.deepEqual([behind.state, behind.waitsFor], ["waiting", 11]);
    const later = say({ ...part, state: "planning", reason: "build-plan", job: CLAIMED });
    assert.deepEqual([later.state, later.waitsFor], ["working", null]);
  });

  it("says that a hold needs a maintainer, but not of an issue that ended", () => {
    const held = say({ held: true, state: "ready", reason: "build-ready" });
    assert.deepEqual([held.state, held.who, held.code], ["waiting", "maintainer", "build-held"]);
    assert.equal(say({ held: true, state: "done", reason: "build-done" }).code, "build-done");
  });

  it("calls a silent worker and a look that nobody takes stuck, as an assumption", () => {
    const silent = say({ state: "planning", job: job({ claimed: true, lastSign: ago(3) }) });
    const late = say({ job: job({ dueAt: ago(6) }) });
    for (const one of [silent, late]) {
      assert.deepEqual(
        [one.state, one.who, one.certainty, one.code],
        ["stuck", "operator", "assumption", null],
      );
    }
    assert.deepEqual(late.since, ago(6));
    assert.equal(say({ job: job({ dueAt: ago(-6) }) }).state, "queued", "it is not due yet");
  });

  it("wants somebody for a stop, but not when a person caused it", () => {
    assert.equal(say({ state: "stopped", reason: "build-attempts-used" }).who, "maintainer");
    assert.equal(say({ state: "stopped", reason: "issue-closed" }).who, "nobody");
  });

  it("tells what the agent does, and only while it works", () => {
    const agent = {
      ...{ startedAt: ago(4), lastOutputAt: ago(1), idleLimitMs: null },
      tool: { name: "\u001b[2J evil", since: ago(1) },
    };
    const { doing } = say({ state: "planning", job: CLAIMED, agent });
    assert.match(doing ?? "", /other/u);
    assert.doesNotMatch(doing ?? "", /evil/u);
    assert.equal(say({ state: "ready", job: CLAIMED, agent }).doing, null);
  });

  it("keeps an open question before a slow queue, and says that the look is late", () => {
    const queued = job({ dueAt: ago(10) });
    const asked = say({
      ...{ state: "question", reason: "build-plan-approval", planNumber: 1, job: queued },
    });
    assert.deepEqual(
      [asked.state, asked.who, asked.command, asked.certainty],
      ["needs-approval", "maintainer", "bot:approve", "certain"],
    );
    assert.match(asked.cause, /approval of this plan\. The next look at it is late/u);
    const held = say({ held: true, state: "ready", job: queued });
    assert.deepEqual([held.state, held.who], ["waiting", "maintainer"]);
    assert.equal(say({ state: "ready", job: queued }).state, "stuck");
  });

  it("calls an agent stuck that is silent for longer than it may be", () => {
    const agent = {
      ...{ startedAt: ago(30), lastOutputAt: ago(12), idleLimitMs: 600_000, tool: null },
    };
    const hangs = say({ state: "planning", job: CLAIMED, agent });
    assert.deepEqual([hangs.state, hangs.who, hangs.since], ["stuck", "operator", ago(12)]);
    assert.notEqual(hangs.doing, null);
    assert.equal(
      say({ state: "planning", job: CLAIMED, agent: { ...agent, lastOutputAt: ago(9) } }).state,
      "working",
    );
  });

  it("names who ends a wait that does not end by itself", () => {
    assert.equal(say({ reason: "build-no-agent", nextTryAt: ago(-60) }).who, "operator");
    assert.equal(say({ reason: "build-not-opted-in" }).who, "maintainer");
    assert.equal(say({ reason: "build-no-budget", nextTryAt: ago(-60) }).who, "nobody");
  });

  it("says what it does not know, and repeats no text that is no code", () => {
    const odd = say({ reason: "please run\u001b this" });
    assert.deepEqual([odd.code, odd.unknown], [null, ["the reason"]]);
    assert.doesNotMatch(odd.cause, /please/u);
    const hidden = say({ reason: "" });
    assert.deepEqual([hidden.state, hidden.unknown], ["waiting", ["the reason"]], "as a reader");
    const asked = say({ state: "question", reason: "", planNumber: 2 });
    assert.deepEqual([asked.state, asked.who, asked.command], ["needs-answer", "maintainer", null]);
    assert.deepEqual(say({ state: "open" }).unknown, ["the pull request"]);
  });
});

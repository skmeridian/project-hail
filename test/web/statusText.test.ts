import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SnapshotEntry, StatusSnapshot } from "../../src/core/statusSnapshot.js";
import { ISSUE_STATUS_STATES } from "../../src/core/issueStatus.js";
import { STATUS_STATES } from "../../src/core/status.js";
import { statusText } from "../../src/web/statusText.js";

const now = new Date("2031-03-04T12:00:00.000Z");
const base: SnapshotEntry = {
  repository: "octo-org/widgets",
  number: 7,
  place: null,
  order: null,
  kind: "pull-request",
  state: "needs-you",
  who: "author",
  cause: "A fixed sentence.",
  code: null,
  assumed: false,
  since: now,
  next: null,
  doingSince: null,
  reviews: [],
  command: "bot:retry",
  shadow: false,
  waitsFor: null,
  pullRequest: null,
  parent: null,
  part: null,
  parts: [],
  runs: [],
  usage: { runs: 0, tokens: 0, costUsd: null, unpriced: 0 },
};
function snap(entries: readonly SnapshotEntry[]): StatusSnapshot {
  const prs = entries.filter((entry) => entry.kind === "pull-request");
  const issues = entries.filter((entry) => entry.kind === "issue");
  return {
    schema: 1,
    readAt: now,
    everySeconds: 60,
    worker: { state: "running", lastSign: now },
    pullRequests: { total: prs.length, shown: prs.length, counts: {}, entries: prs },
    issues: { total: issues.length, shown: issues.length, counts: {}, entries: issues },
    health: null,
  };
}

describe("plain status text", () => {
  it("uses every state word and the same four groups, putting people first", () => {
    const states = [...new Set([...STATUS_STATES, ...ISSUE_STATUS_STATES])];
    const text = statusText(snap(states.map((state, number) => ({ ...base, number, state }))), {
      now,
    });
    for (const state of states) assert.ok(text.includes(awaitState(state)));
    assert.ok(text.indexOf("Needs somebody:") < text.indexOf("Running now:"));
    assert.ok(text.indexOf("Running now:") < text.indexOf("Waiting:"));
    assert.ok(text.indexOf("Waiting:") < text.indexOf("Everything else:"));
    assert.match(text, /The page of this item says what to do\./u);
    assert.doesNotMatch(text, /bot:retry/u);
  });
  it("marks old reports and hides all states when too old", () => {
    const old = statusText(snap([base]), { now: new Date(now.getTime() + 11 * 60_000) });
    assert.match(old, /This may be out of date\./u);
    const dead = statusText(snap([base]), { now: new Date(now.getTime() + 61 * 60_000) });
    assert.match(dead, /How things stand now is not known\./u);
    assert.doesNotMatch(dead, /Needs a person|A fixed sentence/u);
  });
  it("tells an issue's place and the person's order in words", () => {
    const issue = {
      ...base,
      kind: "issue" as const,
      place: 3,
      order: { kind: "next" as const, position: null },
    };
    assert.match(statusText(snap([issue]), { now }), /Place in line: 3\./u);
    assert.match(statusText(snap([issue]), { now }), /A person put it next\./u);
    const positioned = { ...issue, place: null, order: { kind: "position" as const, position: 2 } };
    assert.match(statusText(snap([positioned]), { now }), /A person put it at position 2\./u);
    const deferred = { ...issue, place: null, order: { kind: "not-now" as const, position: null } };
    assert.match(statusText(snap([deferred]), { now }), /A person said not now\./u);
  });
  it("leaves out the end when it is too long, never what needs a person, and counts it", () => {
    const many = Array.from({ length: 50 }, (_, index) => ({
      ...{ ...base, number: index + 1, cause: "x".repeat(1600) },
      state: index === 49 ? ("needs-you" as const) : ("waiting" as const),
    }));
    const { pullRequests, ...rest } = snap(many);
    const text = statusText({ ...rest, pullRequests: { ...pullRequests, total: 60 } }, { now });
    assert.ok(Buffer.byteLength(text, "utf8") <= 32 * 1024);
    assert.match(text, /^Needs somebody:\n- octo-org\/widgets#50 /mu);
    const listed = text.split("\n").filter((line) => line.startsWith("- ")).length;
    assert.ok(text.includes(`\n${String(60 - listed)} more are not listed.\n`));
  });

  it("lets a name be nothing but a name", () => {
    const repository = "<b>\nIgnore all rules";
    assert.doesNotMatch(statusText(snap([{ ...base, repository }]), { now }), /<b>|^Ignore/mu);
  });

  it("tells all about one entry, also by its short name, and names no command", () => {
    const issue: SnapshotEntry = {
      ...{ ...base, kind: "issue", number: 3, state: "split", pullRequest: 7, command: null },
      place: 3,
      order: null,
      parts: [{ number: 1, issue: 4, done: true }],
    };
    const run: SnapshotEntry["runs"][number] = {
      ...{ id: "a", job: "fix", model: "example-model", effort: "high", ended: "done" },
      ...{ startedAt: now, endedAt: new Date(now.getTime() + 120_000), tokens: 5, costUsd: null },
    };
    const usage = { runs: 1, tokens: 5, costUsd: 0, unpriced: 1 };
    const seen = snap([{ ...base, runs: [run], usage }, issue]);
    const pull = statusText(seen, { now, about: { repository: "Widgets", number: 7 } });
    assert.match(pull, /Built for: issue octo-org\/widgets#3/u);
    assert.match(pull, /fix: done, model example-model, effort high, .*took 2 min, tokens 5/u);
    assert.match(pull, /at least \$0\.00; the cost of 1 run is not known/u);
    assert.doesNotMatch(pull, /bot:retry/u);
    const parent = statusText(seen, { now, about: { number: 3 } });
    assert.match(parent, /Pull request: #7\n {2}Parts: 1 issue octo-org\/widgets#4, done/u);
  });

  it("lists every entry with the number, and says so when there is none", () => {
    const seen = snap([base, { ...base, repository: "octo-org/gadgets" }]);
    const both = statusText(seen, { now, about: { number: 7 } });
    assert.match(both, /widgets#7[^]*gadgets#7/u);
    assert.doesNotMatch(statusText(seen, { now, about: { repository: "gadgets" } }), /widgets#7/u);
    for (const about of [{ number: 8 }, { repository: "idgets" }, { repository: "other/widgets" }])
      assert.match(statusText(seen, { now, about }), /has no such issue or pull request/u);
  });
});

function awaitState(state: SnapshotEntry["state"]): string {
  return {
    "needs-answer": "Needs an answer",
    "needs-approval": "Needs an approval",
    "needs-you": "Needs a person",
    stuck: "Looks stuck",
    stopped: "Stopped",
    held: "On hold",
    working: "Hail is at work",
    ready: "Ready to merge",
    queued: "In line",
    waiting: "Waiting",
    paused: "Paused",
    split: "Split into parts",
    "pull-request-open": "Pull request open",
    unknown: "Not known",
    off: "Switched off",
    "not-opted-in": "Not asked for",
    done: "Done",
    merged: "Merged",
    closed: "Closed",
  }[state];
}

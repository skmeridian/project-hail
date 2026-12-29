import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { AccountRole, HeldRole, Read } from "../../../src/pipeline/build/facts.js";
import { isDigest } from "../../../src/pipeline/build/facts.js";
import { judgePlan, judgePlanOnBaseMove } from "../../../src/pipeline/build/judgePlan.js";
import type { PlanFacts, PlanRuling, PlanRules } from "../../../src/pipeline/build/judgePlan.js";
import { judgeChildAfterParentClose, mayBuild } from "../../../src/pipeline/build/mayBuild.js";
import type { BuildFacts } from "../../../src/pipeline/build/mayBuild.js";
import { mayStartNext } from "../../../src/pipeline/build/mayStartNext.js";
import { rankBuilds } from "../../../src/pipeline/build/rankBuilds.js";
import type {
  AppliedLabel,
  BuildOrder,
  ManualOrder,
  RankItem,
  WaitFor,
} from "../../../src/pipeline/build/rankBuilds.js";
import type { PartOutcome } from "../../../src/pipeline/build/types/results.js";

const known = <T>(value: T): Read<T> => ({ ok: true, value });
const unread = <T>(): Read<T> => ({ ok: false });

const maintainer: AccountRole = { accountId: "1001", role: "maintainer" };
const operator: AccountRole = { accountId: "1002", role: "operator" };
const contributor: AccountRole = { accountId: "2002", role: "contributor" };
const WHEN = "2026-01-02T00:00:00.000Z";
function facts(over: Partial<BuildFacts> = {}): BuildFacts {
  const digest = over.digest?.ok ? over.digest.value : "digest";
  return {
    enabled: true,
    open: known(true),
    labelOn: known(true),
    appliedBy: known(maintainer),
    digest: known(digest),
    optInHistory: known({ state: "stands", digest: "digest" }),
    plannedDigest: known(null),
    parentConsent: known(null),
    openPullRequest: known("none"),
    ...over,
  };
}

describe("mayBuild", () => {
  const cases: readonly [Partial<BuildFacts>, "go" | "not yet" | "stopped"][] = [
    [{}, "go"],
    [{ enabled: false }, "not yet"],
    [{ open: unread() }, "not yet"],
    [{ open: known(false) }, "not yet"],
    [{ labelOn: unread() }, "not yet"],
    [{ labelOn: known(false) }, "not yet"],
    [{ appliedBy: unread() }, "not yet"],
    [{ appliedBy: known(contributor) }, "not yet"],
    [{ appliedBy: known(operator) }, "go"],
    [{ optInHistory: unread() }, "not yet"],
    [{ optInHistory: known({ state: "needs-label" }) }, "stopped"],
    [{ digest: unread() }, "stopped"],
    [{ digest: known("changed") }, "stopped"],
  ];

  it("goes, waits or stops from the facts, and never from an unreadable one", () => {
    for (const [over, outcome] of cases) {
      assert.equal(mayBuild(facts(over)).outcome, outcome);
    }
  });

  it("uses complete opt-in history and respects a child's recorded parent opt-in", () => {
    assert.equal(
      mayBuild(facts({ optInHistory: known({ state: "stands", digest: "digest" }) })).outcome,
      "go",
    );
    assert.equal(
      mayBuild(facts({ optInHistory: known({ state: "needs-label" }) })).outcome,
      "stopped",
    );
    assert.equal(mayBuild(facts({ optInHistory: unread() })).outcome, "not yet");
    assert.equal(
      mayBuild(
        facts({
          optInHistory: known({ state: "stands", digest: "digest" }),
          plannedDigest: known("old"),
        }),
      ).outcome,
      "not yet",
    );
    assert.equal(
      mayBuild(
        facts({
          parentConsent: known({
            open: true,
            labelOn: false,
            appliedBy: maintainer,
            childCreatorId: "hail-1",
            hailAccountIds: ["hail-1"],
            childMarker: "parent-1",
            parentMarker: "parent-1",
          }),
          openPullRequest: known("none"),
        }),
      ).outcome,
      "stopped",
    );
    assert.equal(
      mayBuild(
        facts({
          parentConsent: known({
            open: true,
            labelOn: false,
            appliedBy: maintainer,
            childCreatorId: "hail-1",
            hailAccountIds: ["hail-1"],
            childMarker: "parent-1",
            parentMarker: "parent-1",
          }),
          openPullRequest: known({ state: "open", number: 88 }),
        }),
      ).outcome,
      "stopped",
    );
    assert.equal(
      mayBuild(
        facts({
          parentConsent: known({
            open: true,
            labelOn: true,
            appliedBy: contributor,
            childCreatorId: "hail-1",
            hailAccountIds: ["hail-1"],
            childMarker: "parent-1",
            parentMarker: "parent-1",
          }),
        }),
      ).outcome,
      "stopped",
    );
    assert.equal(
      mayBuild(
        facts({
          appliedBy: known(contributor),
          parentConsent: known({
            open: true,
            labelOn: true,
            appliedBy: maintainer,
            childCreatorId: "hail-1",
            hailAccountIds: ["hail-1"],
            childMarker: "parent-1",
            parentMarker: "parent-1",
          }),
        }),
      ).outcome,
      "go",
    );
    assert.equal(
      mayBuild(
        facts({
          parentConsent: known({
            open: true,
            labelOn: false,
            appliedBy: maintainer,
            childCreatorId: "hail-1",
            hailAccountIds: ["hail-1"],
            childMarker: "parent-1",
            parentMarker: "parent-1",
          }),
          openPullRequest: known({ state: "open", number: 88 }),
        }),
      ).outcome,
      "stopped",
    );
  });

  it("stops an unopted parent and applies the closed-parent rule to its child", () => {
    const parent = {
      open: false,
      labelOn: true,
      appliedBy: maintainer,
      childCreatorId: "hail-1",
      hailAccountIds: ["hail-1"],
      childMarker: "parent-1",
      parentMarker: "parent-1",
    };
    assert.equal(
      mayBuild(facts({ parentConsent: known({ ...parent, open: true, appliedBy: contributor }) }))
        .code,
      "parent-not-opted-in",
    );
    assert.equal(mayBuild(facts({ parentConsent: known(parent) })).code, "parent-closed");
    assert.equal(
      mayBuild(
        facts({
          parentConsent: known(parent),
          openPullRequest: known({ state: "open", number: 88 }),
        }),
      ).code,
      "has-pull-request",
      "an open pull request lets later child rules decide",
    );
    assert.equal(
      mayBuild(facts({ parentConsent: known({ ...parent, open: true, appliedBy: contributor }) }))
        .code,
      "parent-not-opted-in",
    );
  });

  it("requires all build facts and usable digests", () => {
    assert.equal(mayBuild(facts({ plannedDigest: unread() })).outcome, "not yet");
    assert.equal(mayBuild(facts({ parentConsent: unread() })).outcome, "not yet");
    assert.equal(mayBuild(facts({ openPullRequest: unread() })).outcome, "not yet");
    assert.equal(mayBuild(facts({ digest: known("") })).outcome, "stopped");
    assert.equal(isDigest(" plan"), false);
    assert.equal(isDigest(""), false);
    assert.equal(isDigest("plan"), true);
    const existing = mayBuild(facts({ openPullRequest: known({ state: "open", number: 73 }) }));
    assert.equal(existing.outcome, "stopped");
    assert.match(existing.reason, /#73/u);
    assert.equal(judgeChildAfterParentClose(known("none")).outcome, "stop");
    assert.equal(
      judgeChildAfterParentClose(known({ state: "open", number: 74 })).outcome,
      "continue",
    );
    assert.equal(judgeChildAfterParentClose(unread()).outcome, "wait");
  });
});

const order: BuildOrder = {
  topLabel: "urgent",
  priorityLabels: ["P0", "P1", "P2", "P3"],
  bugLabel: "bug",
};
const plain: BuildOrder = { priorityLabels: ["P0", "P1", "P2", "P3"], bugLabel: "bug" };

function applied(name: string, role: HeldRole = "maintainer", accountId = "1001"): AppliedLabel {
  return { name, appliedBy: known({ accountId, role }) };
}

function item(
  number: number,
  extras: {
    readonly at?: string;
    readonly optedInAt?: Read<string>;
    readonly labels?: Read<readonly AppliedLabel[]>;
    readonly manual?: ManualOrder;
    readonly waitsFor?: WaitFor;
    readonly held?: Read<string | null>;
  } = {},
): RankItem {
  const row: RankItem = {
    number,
    optedInAt: extras.optedInAt ?? known(extras.at ?? WHEN),
    labels: extras.labels ?? known([]),
  };
  return {
    ...row,
    ...(extras.manual !== undefined ? { manual: extras.manual } : {}),
    ...(extras.waitsFor !== undefined ? { waitsFor: extras.waitsFor } : {}),
    ...(extras.held !== undefined ? { held: extras.held } : {}),
  };
}

function both(
  number: number,
  manual: ManualOrder,
  waitsFor: WaitFor,
  extras: { readonly at?: string; readonly labels?: Read<readonly AppliedLabel[]> } = {},
): RankItem {
  return { ...item(number, extras), manual, waitsFor };
}

describe("rankBuilds", () => {
  it("unblocks every dependency state judgeParts marks done and blocks every other state", () => {
    const states: readonly PartOutcome[] = [
      "build",
      "plan again",
      "check again",
      "wait",
      "stop",
      "done",
      "no-change/partial",
      "blocked",
      "too-large",
    ];
    for (const state of states) {
      const ranked = rankBuilds(
        [item(1, { waitsFor: { number: 2, state: known(state) } })],
        plain,
      )[0];
      assert.equal(ranked?.startable, state === "done", `${state} dependency`);
      assert.equal(
        ranked?.stops,
        state === "stop" ||
          state === "no-change/partial" ||
          state === "blocked" ||
          state === "too-large",
      );
    }
  });
  it("puts next before a position, then the top label, a priority, a bug and the longest wait", () => {
    const ranked = rankBuilds(
      [
        item(4, { labels: known([applied("bug"), applied("P2")]) }),
        item(2, { manual: { kind: "position", at: 5 }, labels: known([applied("P0")]) }),
        item(9, {
          manual: { kind: "next" },
          labels: known([applied("urgent"), applied("p0"), applied("bug")]),
        }),
        item(3, { at: "2026-01-01T00:00:00.000Z" }),
        item(7, { at: "2026-03-01T00:00:00.000Z" }),
        item(8, { manual: { kind: "position", at: -1 } }),
        item(16, { labels: known([applied("urgent")]) }),
        item(15, { labels: known([applied("P0")]) }),
        item(11, { labels: known([applied("bug")]) }),
      ],
      order,
    );
    assert.deepEqual(
      ranked.map((row) => row.number),
      [9, 8, 2, 16, 15, 4, 11, 3, 7],
    );
    assert.deepEqual(
      ranked.map((row) => row.place),
      [1, 2, 3, 4, 5, 6, 7, 8, 9],
    );
    assert.equal(
      ranked[0]?.reason,
      "It is marked next, it has the top label, it has priority P0, it has the bug label, and it was opted in at 2026-01-02T00:00:00.000Z.",
    );
    assert.equal(
      ranked.every((row) => row.startable),
      true,
    );
  });

  it("ignores a label a maintainer did not apply, and a top label that is not configured", () => {
    const ranked = rankBuilds(
      [
        item(1, {
          labels: known([applied("P0", "contributor", "2002"), applied("urgent", "none", "3")]),
        }),
        item(2, { labels: known([applied("P2", "operator", "9")]) }),
        item(5, { labels: unread() }),
      ],
      plain,
    );
    assert.deepEqual(
      ranked.map((row) => row.number),
      [2, 1, 5],
    );
    assert.match(ranked[0]?.reason ?? "", /it has priority P2/);
    assert.match(ranked[1]?.reason ?? "", /it has no priority label/);
    assert.equal(ranked[1]?.reason.includes("top"), false);
    assert.equal(
      rankBuilds([item(7)], plain)[0]?.reason,
      "It has no manual place, it has no priority label, it has no bug label, and it was opted in at 2026-01-02T00:00:00.000Z.",
    );
  });

  it("does not start an issue that is not now, unreadable, or waiting, and a circle does not hang", () => {
    const closed = rankBuilds([item(4, { waitsFor: { number: 9, state: known("done") } })], plain);
    assert.equal(closed[0]?.startable, true);
    const held = rankBuilds(
      [
        item(3),
        both(4, { kind: "not now" }, { number: 9, state: known("wait") }),
        item(12, { manual: { kind: "next" }, optedInAt: unread() }),
        item(6, { manual: { kind: "position", at: 1.5 } }),
        item(1, { waitsFor: { number: 2, state: unread() } }),
        item(2, { waitsFor: { number: 1, state: known("wait") } }),
      ],
      plain,
    );
    const by = (number: number) => held.find((row) => row.number === number);
    assert.equal(by(3)?.startable, true);
    assert.equal(by(3)?.place, 1);
    assert.equal(
      by(4)?.reason,
      "A person marked it not now. It waits for issue 9, which is not done yet, and it does not block the issues behind it.",
    );
    assert.equal(by(12)?.startable, false);
    assert.match(by(12)?.reason ?? "", /could not be read/);
    assert.match(by(2)?.reason ?? "", /not done yet/);
    assert.equal((by(2)?.reason ?? "").includes("circle"), false);
    assert.match(by(6)?.reason ?? "", /manual order could not be read/);
    assert.match(by(1)?.reason ?? "", /could not be read/);
    assert.equal((by(1)?.reason ?? "").includes("circle"), false);
    const circle = rankBuilds(
      [
        item(1, { waitsFor: { number: 2, state: known("wait") } }),
        item(2, { waitsFor: { number: 1, state: known("wait") } }),
        item(7, { waitsFor: { number: 7, state: known("wait") } }),
      ],
      plain,
    );
    assert.equal(
      circle.every((row) => row.startable),
      false,
    );
    assert.match(circle[0]?.reason ?? "", /circle/);
    const duplicate = rankBuilds(
      [item(2), item(2, { waitsFor: { number: 2, state: known("wait") } })],
      plain,
    );
    const later = duplicate.find((row) => !row.startable);
    assert.match(later?.reason ?? "", /not done yet/);
    assert.equal((later?.reason ?? "").includes("circle"), false);
    assert.deepEqual(
      circle.map((row) => row.place),
      [1, 2, 3],
    );
    const chain = Array.from({ length: 50 }, (_, index) => {
      const number = index + 1;
      return number === 50
        ? item(number)
        : item(number, { waitsFor: { number: number + 1, state: known("wait") } });
    });
    const walked = rankBuilds(chain, plain);
    assert.equal(walked.length, 50);
    assert.equal(walked[0]?.number, 50);
    assert.equal(walked[0]?.startable, true);
    assert.match(walked.find((row) => row.number === 10)?.reason ?? "", /issue 11/);
  });

  it("does not let a held, waiting or stopped part block the issues behind it", () => {
    const cases: readonly [RankItem, boolean, boolean, RegExp][] = [
      [item(2, { waitsFor: { number: 9, state: known("wait") } }), false, false, /not done yet/u],
      [item(3, { waitsFor: { number: 9, state: known("done") } }), true, false, /no manual place/u],
      [item(4, { waitsFor: { number: 9, state: known("stop") } }), false, true, /the rest stops/u],
      [
        item(5, {
          held: known("It is held, so it waits and does not block the issues behind it."),
        }),
        false,
        false,
        /does not block/u,
      ],
      [item(6, { held: known(null) }), true, false, /no manual place/u],
      [item(7, { held: unread() }), false, false, /could not be read/u],
    ];
    const ranked = rankBuilds(
      cases.map(([row]) => row),
      plain,
    );
    const behind = rankBuilds(
      [
        item(8),
        item(5, {
          held: known("It is held, so it waits and does not block the issues behind it."),
        }),
      ],
      plain,
    );
    assert.equal(behind[0]?.number, 8);
    assert.equal(behind[0]?.startable, true);
    assert.equal(behind[1]?.stops, false);
    for (const [row, startable, stops, reason] of cases) {
      const found = ranked.find((place) => place.number === row.number);
      assert.equal(found?.startable, startable);
      assert.equal(found?.stops, stops);
      assert.match(found?.reason ?? "", reason);
    }
  });
});

describe("mayStartNext", () => {
  const open = (value: number) => ({
    maxOpenPrs: 3,
    openCount: known(value),
    building: known(false),
  });

  it("starts one build when the count is readable and under the cap", () => {
    assert.deepEqual(mayStartNext(open(2)), { start: true, reason: "A build may start." });
    assert.equal(mayStartNext(open(3)).start, false);
    assert.match(mayStartNext(open(3)).reason, /3 open pull requests, and the limit is 3/);
    assert.match(mayStartNext({ ...open(0), building: known(true) }).reason, /already running/);
    assert.match(mayStartNext({ ...open(0), building: unread() }).reason, /could not be read/);
    assert.match(mayStartNext({ ...open(0), openCount: unread() }).reason, /could not be read/);
    assert.equal(mayStartNext({ ...open(-1) }).start, false);
    assert.equal(
      mayStartNext({ maxOpenPrs: 0, openCount: known(0), building: known(false) }).start,
      false,
    );
  });
});

const rules: PlanRules = {
  maxChangedLines: 600,
  maxFiles: 60,
  maxShare: 0.5,
  maxParts: 5,
  whenTooBig: "split",
  splitNotice: "comment",
  approval: { mode: "never", labels: [] },
};

function plan(over: Partial<PlanFacts> = {}): PlanFacts {
  return {
    unclear: known(false),
    needsApproval: known(false),
    question: known(false),
    protectedPath: known(false),
    lines: known(10),
    files: known(1),
    parts: known([]),
    approvalLabels: known([]),
    approval: known(null),
    digest: known("plan-1"),
    premise: known("still-true"),
    evidence: known({ file: "src/a.ts", line: 4, quote: "return 1", holds: true }),
    ...over,
  };
}

const half = known([
  { lines: 100, files: 1 },
  { lines: 100, files: 1 },
]);

describe("judgePlan", () => {
  it("builds a plan that fits, and holds it only when approval is required", () => {
    assert.deepEqual(judgePlan(plan(), rules), {
      outcome: "build",
      reason: "The plan fits in one pull request.",
    });
    assert.equal(judgePlan(plan({ lines: known(300), files: known(30) }), rules).outcome, "build");
    assert.equal(
      judgePlan(plan({ lines: known(301) }), { ...rules, maxShare: 1 }).outcome,
      "build",
    );
    assert.equal(
      judgePlan(plan({ lines: known(60) }), { ...rules, maxShare: 0.1 }).outcome,
      "build",
    );
    assert.equal(
      judgePlan(plan({ lines: known(0) }), { ...rules, maxChangedLines: 1 }).outcome,
      "build",
    );
    const always = { ...rules, approval: { mode: "always" as const, labels: [] } };
    assert.equal(judgePlan(plan(), always).outcome, "wait for approval");
    assert.equal(
      judgePlan(plan({ approvalLabels: unread() }), {
        ...rules,
        approval: { mode: "labels", labels: ["ship"] },
      }).outcome,
      "wait for approval",
    );
    assert.equal(
      judgePlan(plan({ approvalLabels: known(["SHIP"]) }), {
        ...rules,
        approval: { mode: "labels", labels: ["ship"] },
      }).outcome,
      "wait for approval",
    );
    assert.equal(
      judgePlan(plan({ approvalLabels: known(["other"]) }), {
        ...rules,
        approval: { mode: "labels", labels: ["ship"] },
      }).outcome,
      "build",
    );
    assert.equal(
      judgePlan(plan(), { ...rules, approval: { mode: "labels", labels: [] } }).outcome,
      "wait for approval",
    );
  });

  it("splits a large plan, asks, proposes, or turns a part that is still too large into a question", () => {
    const large = plan({ lines: known(400), files: known(2), parts: half });
    const split = judgePlan(large, rules);
    assert.equal(split.outcome, "split");
    if (split.outcome === "split") {
      assert.equal(split.notice, "comment");
      assert.match(split.reason, /split into 2 parts, and a comment is posted/);
    }
    const quiet = judgePlan(large, { ...rules, splitNotice: "none" });
    if (quiet.outcome === "split") assert.equal(quiet.notice, "none");
    const asked = judgePlan(large, { ...rules, whenTooBig: "ask", splitNotice: "none" });
    assert.equal(asked.outcome, "ask before the split");
    assert.equal(judgePlan(large, { ...rules, whenTooBig: "propose" }).outcome, "propose only");
    assert.equal(
      judgePlan(large, { ...rules, approval: { mode: "always", labels: [] } }).outcome,
      "split",
    );
    const oversized = known([
      { lines: 301, files: 1 },
      { lines: 10, files: 1 },
    ]);
    for (const whenTooBig of ["split", "ask", "propose"] as const) {
      const ruling = judgePlan(plan({ lines: known(400), parts: oversized }), {
        ...rules,
        whenTooBig,
      });
      assert.equal(ruling.outcome, "question");
      assert.match(ruling.reason, /not split again/);
    }
    assert.match(
      judgePlan(plan({ lines: known(400), parts: known([{ lines: 10, files: 1 }]) }), rules).reason,
      /at least two/,
    );
    const many = known(Array.from({ length: 6 }, () => ({ lines: 10, files: 1 })));
    assert.match(
      judgePlan(plan({ lines: known(400), parts: many }), rules).reason,
      /at most 5 parts/,
    );
    assert.equal(
      judgePlan(plan({ lines: known(61) }), { ...rules, maxShare: 0.1 }).outcome,
      "question",
    );
    assert.equal(
      judgePlan(plan({ lines: known(1) }), { ...rules, maxChangedLines: 1 }).outcome,
      "question",
    );
  });

  it("asks a question before a protected path, and stops when the path cannot be read", () => {
    assert.equal(
      judgePlan(plan({ unclear: known(true), protectedPath: known(true) }), rules).outcome,
      "question",
    );
    assert.match(judgePlan(plan({ unclear: unread() }), rules).reason, /could not be read/);
    assert.match(judgePlan(plan({ needsApproval: known(true) }), rules).reason, /money, art/);
    assert.equal(judgePlan(plan({ question: known(true) }), rules).outcome, "question");
    assert.equal(
      judgePlan(plan({ protectedPath: unread(), lines: unread() }), rules).outcome,
      "protected",
    );
    assert.equal(judgePlan(plan({ lines: unread() }), rules).outcome, "question");
    assert.match(judgePlan(plan(), { ...rules, maxChangedLines: 0 }).reason, /not usable/);
    assert.equal(
      judgePlan(plan({ lines: known(400) }), { ...rules, maxParts: 1 }).outcome,
      "question",
    );
  });

  it("uses approval only for the matching plan, while its own question still needs clarification", () => {
    const approved: PlanFacts = {
      ...plan(),
      approval: known({ digest: "plan-1" }),
    };
    const always = { ...rules, approval: { mode: "always" as const, labels: [] } };
    assert.equal(judgePlan(approved, always).outcome, "build");
    // What is still needed came up after the approval.
    assert.equal(
      judgePlan({ ...approved, needsApproval: known(true) }, always).outcome,
      "question",
    );
    const splitRules = { ...always, whenTooBig: "ask" as const };
    assert.equal(
      judgePlan(
        {
          ...approved,
          lines: known(1000),
          parts: known([
            { lines: 10, files: 1 },
            { lines: 10, files: 1 },
          ]),
        },
        splitRules,
      ).outcome,
      "split",
    );
    assert.equal(judgePlan({ ...approved, question: known(true) }, always).outcome, "question");
    assert.equal(
      judgePlan({ ...approved, digest: known("moved") }, always).outcome,
      "wait for approval",
    );
    assert.equal(
      judgePlan({ ...approved, approval: known({ digest: "" }), digest: known("") }, always)
        .outcome,
      "wait for approval",
    );
  });

  it("re-plans moved bases when approval evidence or named files changed", () => {
    const unchanged = {
      moved: known(true),
      approval: known({ digest: "plan-1" }),
      digest: known("plan-1"),
      evidenceUnchanged: known(true),
      changedNamedFiles: known([]),
      replans: 0,
      maxReplans: 2,
    };
    assert.equal(judgePlanOnBaseMove(unchanged).outcome, "keep");
    const evidence = judgePlanOnBaseMove({ ...unchanged, evidenceUnchanged: known(false) });
    assert.equal(evidence.outcome, "plan again");
    assert.match(evidence.reason, /evidence changed/u);
    const file = judgePlanOnBaseMove({ ...unchanged, changedNamedFiles: known(["src/a.ts"]) });
    assert.equal(file.outcome, "plan again");
    assert.match(file.reason, /src\/a.ts/u);
    assert.equal(
      judgePlanOnBaseMove({ ...unchanged, evidenceUnchanged: unread() }).outcome,
      "plan again",
    );
    assert.equal(judgePlanOnBaseMove({ ...unchanged, approval: known(null) }).outcome, "keep");
    assert.equal(
      judgePlanOnBaseMove({
        ...unchanged,
        evidenceUnchanged: known(false),
        replans: 2,
      }).outcome,
      "keep",
    );
  });

  it("finishes an already-done premise when the evidence holds, and asks when it does not", () => {
    const evidence = { file: "src/a.ts", line: 4, quote: "return 1", holds: true };
    const cases: readonly [Partial<PlanFacts>, PlanRuling["outcome"], RegExp][] = [
      [{}, "build", /fits/u],
      [{ premise: known("partly-done") }, "build", /fits/u],
      [{ premise: known("already-done") }, "already done", /nothing is built/u],
      [
        { premise: known("already-done"), protectedPath: known(true), lines: known(900) },
        "already done",
        /one comment/u,
      ],
      [{ premise: unread() }, "question", /premise could not be read/u],
      [
        { premise: known("partly-done"), evidence: unread() },
        "question",
        /evidence could not be read/u,
      ],
      [
        { premise: known("partly-done"), evidence: known({ ...evidence, holds: false }) },
        "question",
        /does not hold/u,
      ],
      [
        { premise: known("already-done"), evidence: known({ ...evidence, holds: false }) },
        "question",
        /does not hold/u,
      ],
      [
        { premise: known("partly-done"), evidence: known({ ...evidence, line: 0 }) },
        "question",
        /does not hold/u,
      ],
      [
        { premise: known("partly-done"), evidence: known({ ...evidence, file: "../a.ts" }) },
        "question",
        /does not hold/u,
      ],
      [
        { premise: known("partly-done"), evidence: known({ ...evidence, quote: "" }) },
        "question",
        /does not hold/u,
      ],
    ];
    for (const [over, outcome, reason] of cases) {
      const ruling = judgePlan(plan(over), rules);
      assert.equal(ruling.outcome, outcome);
      assert.match(ruling.reason, reason);
    }
  });
});

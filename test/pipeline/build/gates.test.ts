import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_ASK_FIRST_PATHS } from "../../../src/config/schema/build.js";
import { commentBrief } from "../../../src/pipeline/build/brief.js";
import type { BriefComment } from "../../../src/pipeline/build/brief.js";
import { concerns } from "../../../src/pipeline/build/concerns.js";
import type { ConcernFacts, ConcernRules } from "../../../src/pipeline/build/concerns.js";
import type { AccountRole, Read } from "../../../src/pipeline/build/facts.js";
import { judgeAttempt, judgeParts, mayResume } from "../../../src/pipeline/build/judgeAttempt.js";
import type { AttemptFacts, PartLink } from "../../../src/pipeline/build/judgeAttempt.js";
import { judgeBeforePush, pullRequestState } from "../../../src/pipeline/build/judgeBeforePush.js";
import type { PushFacts } from "../../../src/pipeline/build/judgeBeforePush.js";
import { judgeProof } from "../../../src/pipeline/build/judgeProof.js";
import type { ProofFacts, TestRun } from "../../../src/pipeline/build/judgeProof.js";
import { mayClose, readCompletion, stripClosing } from "../../../src/pipeline/build/mayClose.js";
import type { CloseFacts } from "../../../src/pipeline/build/mayClose.js";

const known = <T>(value: T): Read<T> => ({ ok: true, value });
const unread = <T>(): Read<T> => ({ ok: false });
const maintainer: AccountRole = { accountId: "1001", role: "maintainer" };
const contributor: AccountRole = { accountId: "2002", role: "contributor" };

describe("judgeBeforePush", () => {
  const ready: PushFacts = {
    stored: known(true),
    labelOn: known(true),
    appliedBy: known(maintainer),
    digest: known("abc"),
    optedDigest: known("abc"),
    held: known(false),
    openCount: known(1),
    maxOpenPrs: 3,
    waited: 0,
    maxWaits: 2,
    pullRequest: known(false),
    baseMoved: known(false),
    changed: known(true),
  };
  const cases: readonly [Partial<PushFacts>, string, RegExp][] = [
    [{}, "publish", /can be published/u],
    [{ labelOn: known(false) }, "stop", /not on the issue/u],
    [{ labelOn: unread() }, "stop", /could not be read/u],
    [{ appliedBy: known(contributor) }, "stop", /not set by a maintainer/u],
    [{ digest: known("now") }, "stop", /new opt-in/u],
    [{ digest: unread() }, "stop", /could not be read/u],
    [{ held: known(true) }, "stop", /held/u],
    [{ held: unread() }, "stop", /held could not be read/u],
    [{ pullRequest: known(true) }, "stop", /already has a pull request/u],
    [{ pullRequest: unread() }, "stop", /could not be read/u],
    [{ stored: known(false) }, "stop", /not started from here/u],
    [{ baseMoved: known(true) }, "check again", /not built again/u],
    [{ baseMoved: unread() }, "stop", /base could not be read/u],
    [{ changed: known(false) }, "no change", /not tried again/u],
    [{ openCount: known(3) }, "wait for a place", /stored build waits/u],
    [{ openCount: known(3), waited: 2 }, "wait for a place", /one notice/u],
    [{ openCount: known(3), waited: 3 }, "wait for a place", /stored build waits/u],
    [{ openCount: unread() }, "stop", /could not be read/u],
    [{ maxOpenPrs: 0 }, "stop", /not usable/u],
  ];

  it("publishes, waits, stops, checks again, or records no change", () => {
    for (const [over, outcome, reason] of cases) {
      const ruling = judgeBeforePush({ ...ready, ...over });
      assert.equal(ruling.outcome, outcome);
      assert.match(ruling.reason, reason);
      if (ruling.outcome === "stop" || ruling.outcome === "no change")
        assert.equal(ruling.free, true);
      if (ruling.outcome === "wait for a place") assert.equal(ruling.blocks, false);
    }
    const bounded = judgeBeforePush({ ...ready, openCount: known(3), waited: 2 });
    const later = judgeBeforePush({ ...ready, openCount: known(3), waited: 3 });
    assert.equal(bounded.outcome === "wait for a place" && bounded.notice, true);
    assert.equal(later.outcome === "wait for a place" && later.notice, false);
    assert.equal(pullRequestState(known(true)).state, "ready");
    assert.equal(pullRequestState(known(false)).state, "draft");
    assert.equal(pullRequestState(unread()).state, "draft");
  });
});

describe("concerns", () => {
  const rules: ConcernRules = { labels: ["money"], paths: ["**/auth/**"], words: ["art"] };
  const clear: ConcernFacts = {
    when: "plan",
    labels: known([]),
    paths: known(["src/a.ts"]),
    text: known("A small change."),
    added: known([]),
  };

  it("keeps every rule and any question the agent adds", () => {
    const cases: readonly [Partial<ConcernFacts>, ConcernRules, string, RegExp][] = [
      [{}, rules, "clear", /Nothing here/u],
      [{ labels: known(["Money"]) }, rules, "question", /question/u],
      [{ paths: known(["src/auth/session.ts"]) }, rules, "question", /question/u],
      [{ text: known("The art is unsettled.") }, rules, "question", /question/u],
      [{ text: known("Start here.") }, rules, "clear", /Nothing here/u],
      [
        { added: known(["Which file?"]) },
        { labels: [], paths: [], words: [] },
        "question",
        /question/u,
      ],
      [{ when: "built", paths: known(["src/auth/session.ts"]) }, rules, "held", /created held/u],
      [{ paths: unread() }, rules, "question", /could not be read/u],
      [
        { added: unread(), paths: known(["src/auth/session.ts"]) },
        rules,
        "question",
        /could not be read/u,
      ],
    ];
    for (const [over, rule, outcome, reason] of cases) {
      const ruling = concerns(rule, { ...clear, ...over });
      assert.equal(ruling.outcome, outcome);
      assert.match(ruling.reason, reason);
    }
    const both = concerns(rules, {
      ...clear,
      paths: known(["src/auth/session.ts"]),
      added: known([]),
    });
    assert.equal(both.concerns[0]?.source, "rule");
    const added = concerns(rules, {
      ...clear,
      paths: known(["src/auth/session.ts"]),
      added: known(["Which file?"]),
    });
    assert.deepEqual(
      added.concerns.map((concern) => concern.source),
      ["rule", "agent"],
    );
  });

  it("asks about the default paths for sign-in, secrets, payment and CI", () => {
    const rule: ConcernRules = { labels: [], paths: [...DEFAULT_ASK_FIRST_PATHS], words: [] };
    const hits = [
      "src/auth/session.ts",
      ".env",
      "keys/a.pem",
      "src/billing/pay.ts",
      ".github/workflows/ci.yml",
    ];
    for (const file of hits) {
      const ruling = concerns(rule, { ...clear, paths: known([file]) });
      assert.equal(ruling.outcome, "question", file);
    }
    assert.equal(concerns(rule, { ...clear, paths: known(["src/widget.ts"]) }).outcome, "clear");
  });
});

describe("judgeProof", () => {
  const proof = (over: Partial<ProofFacts> = {}): ProofFacts => ({
    test: known("widgets works"),
    base: known("assertion-failed"),
    head: known("passed"),
    missingModule: known(null),
    addedModules: known([]),
    changedPaths: known(["src/a.ts"]),
    dependencyApproval: known(false),
    ...over,
  });
  const run = (base: TestRun, head: TestRun = "passed"): Partial<ProofFacts> => ({
    base: known(base),
    head: known(head),
  });

  it("proves a failing test, refuses a weak run, and exempts one class of path", () => {
    const cases: readonly [Partial<ProofFacts>, string][] = [
      [{}, "proven"],
      [{ changedPaths: known(["README.md"]) }, "exempt"],
      [{ changedPaths: known(["src/a.test.ts", "test/b.ts"]) }, "exempt"],
      [{ changedPaths: known([".github/workflows/ci.yml"]) }, "exempt"],
      [
        {
          changedPaths: known(["package.json", "pnpm-lock.yaml"]),
          dependencyApproval: known(true),
        },
        "exempt",
      ],
      [{ changedPaths: known(["package.json"]), ...run("passed") }, "not proven"],
      [{ changedPaths: known(["README.md", "src/a.ts"]) }, "proven"],
      [run("cannot-run"), "not proven here"],
      [{ head: known("cannot-run") }, "not proven here"],
      [run("zero-tests"), "not proven"],
      [run("timed-out"), "not proven"],
      [run("load-failed"), "not proven"],
      [run("passed"), "not proven"],
      [run("missing-import"), "not proven"],
      [
        {
          ...run("missing-import"),
          missingModule: known("./added.js"),
          addedModules: known(["src/added.js", "added.js"]),
        },
        "proven",
      ],
      [{ changedPaths: known([]) }, "not proven"],
      [{ changedPaths: unread() }, "not proven"],
      [{ test: known("") }, "not proven"],
      [{ base: unread() }, "not proven"],
    ];
    for (const [over, outcome] of cases) assert.equal(judgeProof(proof(over)).outcome, outcome);
    const dependency = judgeProof(proof({ changedPaths: known(["docs/package.json"]) }));
    assert.equal(dependency.outcome, "proven");
    const approved = judgeProof(
      proof({ changedPaths: known(["docs/package.json"]), dependencyApproval: known(true) }),
    );
    assert.equal(approved.outcome, "exempt");
    if (approved.outcome === "exempt") assert.equal(approved.class, "dependency");
  });
});

describe("mayClose", () => {
  const close = (over: Partial<CloseFacts> = {}): CloseFacts => ({
    completion: known("full"),
    partsMerged: known(true),
    ...over,
  });

  it("closes only on an explicit full completion with every part merged", () => {
    const cases: readonly [Partial<CloseFacts>, boolean, "closing" | "refers to"][] = [
      [{}, true, "closing"],
      [{ completion: known("partial") }, false, "refers to"],
      [{ completion: unread() }, false, "refers to"],
      [{ partsMerged: known(false) }, false, "refers to"],
      [{ partsMerged: unread() }, false, "refers to"],
    ];
    for (const [over, closing, words] of cases) {
      assert.deepEqual(
        { close: mayClose(close(over)).close, words: mayClose(close(over)).words },
        { close: closing, words },
      );
    }
    assert.deepEqual(readCompletion("full"), known("full"));
    assert.deepEqual(readCompletion("partial"), known("partial"));
    for (const value of ["Full", "done", "", null, undefined])
      assert.equal(readCompletion(value).ok, false);
  });

  it("strips closing words, including a refusal", () => {
    const cases: readonly [string, string][] = [
      ["Fixes #12", ""],
      ["See Fixes #12 for context", "See for context"],
      ["This does not fix #4, see the tests.", "This, see the tests."],
      ["doesn't close octo-org/widgets#9", ""],
      ["Resolves https://github.com/octo-org/widgets/issues/3", ""],
      ["Fixed GH-15 and moved on", "and moved on"],
      ["The prefix stays", "The prefix stays"],
      ["Please fix the bug", "Please fix the bug"],
    ];
    for (const [message, cleaned] of cases) assert.equal(stripClosing(message), cleaned);
  });
});

describe("commentBrief", () => {
  const comment = (id: string, role: AccountRole["role"], included: boolean): BriefComment => ({
    id,
    by: known({ accountId: "1001", role }),
    included,
  });

  it("names maintainer comments left out, and takes instructions only from maintainers", () => {
    const ruling = commentBrief([
      comment("10", "maintainer", true),
      comment("11", "maintainer", false),
      comment("12", "contributor", true),
      { id: "13", by: unread(), included: true },
    ]);
    assert.deepEqual(ruling.instructions, ["10"]);
    assert.deepEqual(ruling.leftOut, ["11", "13"]);
    assert.match(ruling.reason, /11, 13/u);
  });
});

describe("judgeAttempt", () => {
  const attempt = (over: Partial<AttemptFacts> = {}): AttemptFacts => ({
    cancelled: known(false),
    waiting: known(null),
    previous: known(null),
    failed: known(null),
    ...over,
  });

  it("stops on the same failure twice or a cancel, and skips a hold without blocking", () => {
    const cases: readonly [Partial<AttemptFacts>, string][] = [
      [{}, "clear"],
      [{ failed: known("The tests failed.") }, "retry"],
      [{ previous: known("The base moved."), failed: known("The tests failed.") }, "retry"],
      [{ previous: known("The tests failed."), failed: known("The tests failed.") }, "stop"],
      [{ cancelled: known(true) }, "stop"],
      [{ cancelled: unread() }, "stop"],
      [{ waiting: known("It waits for a design.") }, "skip"],
      [{ waiting: unread() }, "skip"],
      [{ failed: unread() }, "stop"],
    ];
    for (const [over, outcome] of cases) {
      const ruling = judgeAttempt(attempt(over));
      assert.equal(ruling.outcome, outcome);
      if (ruling.outcome === "stop") assert.equal(ruling.free, true);
      if (ruling.outcome === "skip") assert.equal(ruling.blocks, false);
    }
    assert.equal(mayResume(1, 2).resume, true);
    assert.equal(mayResume(2, 2).resume, false);
    assert.equal(mayResume(-1, 2).resume, false);
  });
});

describe("judgeParts", () => {
  const part = (number: number, over: Partial<PartLink> = {}): PartLink => ({
    number,
    built: known(false),
    merged: known(false),
    failed: known(false),
    ...over,
  });

  it("builds in order, plans again on a new base, and stops the rest after a failure", () => {
    const first = judgeParts([part(1), part(2)], known(false));
    assert.deepEqual(
      first.map((row) => row.outcome),
      ["build", "wait"],
    );
    assert.equal(first[1]?.blocks, false);
    const again = judgeParts([part(1, { merged: known(true) }), part(2)], known(true));
    assert.deepEqual(
      again.map((row) => row.outcome),
      ["done", "plan again"],
    );
    const stored = judgeParts([part(1, { built: known(true) })], known(true));
    assert.equal(stored[0]?.outcome, "check again");
    const stopped = judgeParts([part(1, { failed: known(true) }), part(2), part(3)], known(false));
    assert.deepEqual(
      stopped.map((row) => [row.outcome, row.notice]),
      [
        ["stop", true],
        ["stop", false],
        ["stop", false],
      ],
    );
    assert.match(stopped[0]?.reason ?? "", /the rest stops/u);
    const unreadBase = judgeParts([part(1)], unread());
    assert.equal(unreadBase[0]?.outcome, "wait");
  });
});

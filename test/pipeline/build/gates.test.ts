import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { DEFAULT_ASK_FIRST_PATHS } from "../../../src/config/schema/build.js";
import { commentBrief } from "../../../src/pipeline/build/brief.js";
import type { BriefComment } from "../../../src/pipeline/build/brief.js";
import { concerns, storedConcern } from "../../../src/pipeline/build/concerns.js";
import type {
  ConcernFacts,
  ConcernRules,
  FoundConcern,
  PlanApproval,
} from "../../../src/pipeline/build/concerns.js";
import type { AccountRole, Read } from "../../../src/pipeline/build/facts.js";
import { judgeAttempt, judgeParts, mayResume } from "../../../src/pipeline/build/judgeAttempt.js";
import type { AttemptFacts, PartLink } from "../../../src/pipeline/build/judgeAttempt.js";
import { judgeBeforePush, pullRequestState } from "../../../src/pipeline/build/judgeBeforePush.js";
import type { PushFacts } from "../../../src/pipeline/build/judgeBeforePush.js";
import { judgeProof } from "../../../src/pipeline/build/judgeProof.js";
import type { ProofFacts, TestRun } from "../../../src/pipeline/build/judgeProof.js";
import { judgeRun } from "../../../src/pipeline/build/judgeRun.js";
import type { RunFacts, RunOutcome } from "../../../src/pipeline/build/judgeRun.js";
import { mayClose, readCompletion } from "../../../src/pipeline/build/mayClose.js";
import type { CloseFacts } from "../../../src/pipeline/build/mayClose.js";

const known = <T>(value: T): Read<T> => ({ ok: true, value });
const unread = <T>(): Read<T> => ({ ok: false });
const maintainer: AccountRole = { accountId: "1001", role: "maintainer" };
const contributor: AccountRole = { accountId: "2002", role: "contributor" };

describe("judgeBeforePush", () => {
  const ready: PushFacts = {
    unreadFacts: known([]),
    unreadWait: 3_600_000,
    parentConsent: known(null),
    stored: known(true),
    issueOpen: known(true),
    enabled: known(true),
    cancelled: known(false),
    labelOn: known(true),
    appliedBy: known(maintainer),
    digest: known("abc"),
    optInHistory: known({ state: "stands", digest: "abc" }),
    plannedDigest: known("abc"),
    held: known(false),
    openCount: known(1),
    maxOpenPrs: 3,
    waitBeganAt: known(null),
    now: known(0),
    placeNoticeAfter: 7_200_000,
    placeNoticeSent: known(false),
    pullRequest: known(false),
    changedFileOnBase: known(false),
    checkConfigOnBase: known(false),
    rechecked: 0,
    maxRechecks: 2,
    mergesCleanly: known(true),
    changed: known(true),
  };
  const cases: readonly [Partial<PushFacts>, string, RegExp][] = [
    [{}, "publish", /can be published/u],
    [{ labelOn: known(false) }, "stop", /not on the issue/u],
    [{ labelOn: unread() }, "wait", /unread/u],
    [{ appliedBy: known(contributor) }, "stop", /not set by a maintainer/u],
    [{ digest: known("now") }, "stop", /set the label again/u],
    [{ plannedDigest: unread() }, "wait", /plannedDigest/u],
    [{ plannedDigest: known(null) }, "stop", /plan of this build/u],
    [{ plannedDigest: known("") }, "stop", /planning/u],
    [{ digest: unread() }, "wait", /digest/u],
    [{ held: known(true) }, "wait", /waits/u],
    [{ held: unread() }, "wait", /held/u],
    [{ pullRequest: known(true) }, "stop", /already has a pull request/u],
    [{ pullRequest: unread() }, "wait", /pullRequest/u],
    [{ stored: known(false) }, "stop", /not started from here/u],
    [{ changedFileOnBase: known(true) }, "check again", /not built again/u],
    [{ checkConfigOnBase: known(true) }, "check again", /not built again/u],
    [{ changedFileOnBase: unread() }, "wait", /changedFileOnBase/u],
    [{ checkConfigOnBase: unread() }, "wait", /checkConfigOnBase/u],
    [{ changed: known(false) }, "no change", /not published/u],
    [{ openCount: known(3) }, "wait for a place", /stored build waits/u],
    [
      { openCount: known(3), waitBeganAt: known(0), now: known(7_200_000) },
      "wait for a place",
      /one notice/u,
    ],
    [
      { openCount: known(3), waitBeganAt: known(0), now: known(7_200_001) },
      "wait for a place",
      /one notice/u,
    ],
    [{ openCount: unread() }, "wait", /openCount/u],
    [{ maxOpenPrs: 0 }, "stop", /not usable/u],
  ];

  it("publishes, waits, stops, checks again, or records no change", () => {
    for (const [over, outcome, reason] of cases) {
      const ruling = judgeBeforePush({ ...ready, ...over });
      assert.equal(ruling.outcome, outcome);
      assert.match(ruling.reason, reason);
      if (ruling.outcome === "stop" || ruling.outcome === "no change")
        assert.equal(ruling.free, true);
      if (ruling.outcome === "stop") assert.equal(ruling.notice, true);
      if (ruling.outcome === "wait for a place") assert.equal(ruling.blocks, false);
    }
    const bounded = judgeBeforePush({
      ...ready,
      openCount: known(3),
      waitBeganAt: known(0),
      now: known(7_200_000),
    });
    const later = judgeBeforePush({
      ...ready,
      openCount: known(3),
      waitBeganAt: known(0),
      now: known(7_200_001),
      placeNoticeSent: known(true),
    });
    assert.equal(bounded.outcome === "wait for a place" && bounded.notice, true);
    assert.equal(later.outcome === "wait for a place" && later.notice, false);
    assert.equal(judgeBeforePush({ ...ready, held: known(true) }).outcome, "wait");
    assert.equal(
      judgeBeforePush({ ...ready, optInHistory: known({ state: "needs-label" }) }).outcome,
      "stop",
    );
    assert.equal(
      judgeBeforePush({
        ...ready,
        optInHistory: known({ state: "stands", digest: "abc" }),
        plannedDigest: known("old"),
      }).outcome,
      "stop",
    );
    assert.equal(pullRequestState(known(true)).state, "ready");
    assert.equal(pullRequestState(known(false)).state, "draft");
    assert.equal(pullRequestState(unread()).state, "draft");
    const withdrawnParent = judgeBeforePush({
      ...ready,
      parentConsent: known({
        labelOn: false,
        appliedBy: maintainer,
        digest: "parent",
        historyState: "stands",
        historyDigest: "parent",
      }),
    });
    assert.equal(withdrawnParent.outcome, "stop");
    const unreadParent = judgeBeforePush({
      ...ready,
      parentConsent: known({
        labelOn: true,
        appliedBy: maintainer,
        digest: "parent",
        historyState: "unread",
        historyDigest: null,
      }),
      unreadFacts: known([{ name: "parentConsent.history", since: 0 }]),
      now: known(100),
      unreadWait: 100,
    });
    assert.equal(unreadParent.outcome, "stop");
    assert.match(unreadParent.reason, /parentConsent.history/u);
    assert.equal(
      judgeBeforePush({
        ...ready,
        labelOn: unread(),
        unreadFacts: known([{ name: "labelOn", since: 0 }]),
        now: known(10),
        unreadWait: 100,
      }).outcome,
      "wait",
    );
    const expired = judgeBeforePush({
      ...ready,
      labelOn: unread(),
      unreadFacts: known([{ name: "labelOn", since: 0 }]),
      now: known(100),
      unreadWait: 100,
    });
    assert.equal(expired.outcome, "stop");
    assert.match(expired.reason, /labelOn/u);
  });

  it("publishes at the recheck limit when the build still merges, and stops when it does not", () => {
    const moved = { changedFileOnBase: known(true) };
    assert.equal(judgeBeforePush({ ...ready, ...moved, rechecked: 1 }).outcome, "check again");
    const published = judgeBeforePush({ ...ready, ...moved, rechecked: 2 });
    assert.equal(published.outcome, "publish");
    assert.match(published.reason, /merges cleanly/u);
    const checks = judgeBeforePush({
      ...ready,
      checkConfigOnBase: known(true),
      rechecked: 2,
      mergesCleanly: known(true),
    });
    assert.equal(checks.outcome, "publish");
    const dirty = judgeBeforePush({
      ...ready,
      ...moved,
      rechecked: 2,
      mergesCleanly: known(false),
    });
    assert.equal(dirty.outcome, "stop");
    if (dirty.outcome === "stop") assert.equal(dirty.notice, true);
    assert.match(dirty.reason, /does not merge cleanly/u);
    const unreadMerge = judgeBeforePush({
      ...ready,
      ...moved,
      rechecked: 2,
      mergesCleanly: unread(),
    });
    assert.equal(unreadMerge.outcome, "wait");
    const unrelated = judgeBeforePush({ ...ready, rechecked: 9 });
    assert.equal(unrelated.outcome, "publish");
    assert.match(unrelated.reason, /can be published/u);
    const empty = judgeBeforePush({
      ...ready,
      ...moved,
      rechecked: 2,
      changed: known(false),
    });
    assert.equal(empty.outcome, "no change");
    const waiting = judgeBeforePush({ ...ready, ...moved, rechecked: 2, openCount: known(3) });
    assert.equal(waiting.outcome, "wait for a place");
    assert.equal(judgeBeforePush({ ...ready, ...moved, maxRechecks: 0 }).outcome, "stop");
  });

  it("ignores unread conditional facts until their branch needs them", () => {
    assert.equal(judgeBeforePush({ ...ready, mergesCleanly: unread() }).outcome, "publish");
    const parentDigest = "ab".repeat(32);
    const child = {
      parentConsent: known({
        labelOn: true,
        appliedBy: maintainer,
        digest: parentDigest,
        historyState: "stands" as const,
        historyDigest: parentDigest,
      }),
    };
    assert.equal(judgeBeforePush({ ...ready, ...child, appliedBy: unread() }).outcome, "publish");
    assert.equal(judgeBeforePush({ ...ready, appliedBy: unread() }).outcome, "wait");

    const movedAtLimit = { changedFileOnBase: known(true), rechecked: 2 };
    for (const mergesCleanly of [unread<boolean>(), known(true), known(false)]) {
      const ruling = judgeBeforePush({ ...ready, ...movedAtLimit, mergesCleanly });
      if (!mergesCleanly.ok) {
        assert.equal(ruling.outcome, "wait");
        assert.notEqual(ruling.outcome, "publish");
      }
    }

    for (const extra of [
      { waitBeganAt: unread<number | null>() },
      { placeNoticeSent: unread<boolean>() },
    ]) {
      const ruling = judgeBeforePush({ ...ready, openCount: known(3), ...extra });
      assert.equal(ruling.outcome, "wait");
      assert.notEqual(ruling.outcome, "publish");
    }
  });

  it("lets a known stop win over another unread fact", () => {
    const parentNo = {
      labelOn: false,
      appliedBy: maintainer,
      digest: "parent",
      historyState: "stands" as const,
      historyDigest: "parent",
    };
    const cases: readonly Partial<PushFacts>[] = [
      { cancelled: known(true) },
      { issueOpen: known(false) },
      { labelOn: known(false) },
      { enabled: known(false) },
      { parentConsent: known(parentNo) },
    ];
    for (const over of cases) {
      const ruling = judgeBeforePush({ ...ready, ...over, openCount: unread() });
      assert.equal(ruling.outcome, "stop");
    }
  });

  it("accepts an outsider edit that was restored to the approved text", () => {
    const ruling = judgeBeforePush({
      ...ready,
      digest: known("restored"),
      optInHistory: known({ state: "stands", digest: "restored" }),
      plannedDigest: known("restored"),
    });
    assert.equal(ruling.outcome, "publish");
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
    planDigest: known("plan-1"),
    approved: known(null),
  };
  const approval = (
    concerns: readonly { readonly kind: FoundConcern["kind"]; readonly text: string }[],
    digest = "plan-1",
  ): Read<PlanApproval | null> => known({ digest, concerns });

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
    for (const file of [
      "src/auth.ts",
      "src/tokenSecret.ts",
      "db/migrations/001.sql",
      "SRC/AUTH.ts",
    ]) {
      const ruling = concerns(rule, { ...clear, paths: known([file]) });
      assert.equal(ruling.outcome, "question", file);
    }
  });

  it("clears an approved plan, and after the build holds only a new concern", () => {
    const path = "src/auth/session.ts";
    const onPlan = concerns(rules, {
      ...clear,
      paths: known([path]),
      approved: approval([{ kind: "path", text: path }]),
    });
    assert.equal(onPlan.outcome, "clear");
    assert.deepEqual(onPlan.concerns, []);
    const unnamed = concerns(rules, {
      ...clear,
      paths: known([path]),
      approved: approval([]),
    });
    assert.equal(unnamed.outcome, "question");
    const otherDigest = concerns(rules, {
      ...clear,
      paths: known([path]),
      approved: approval([{ kind: "path", text: path }], "other"),
    });
    assert.equal(otherDigest.outcome, "question");
    const unreadable = concerns(rules, {
      ...clear,
      paths: known([path]),
      approved: unread(),
    });
    assert.equal(unreadable.outcome, "question");
    const unreadQuestion = concerns(rules, {
      ...clear,
      paths: known([path]),
      approved: approval([{ kind: "path", text: path }]),
      added: unread(),
    });
    assert.equal(unreadQuestion.outcome, "question");
    const held = concerns(
      { ...rules, paths: ["**/auth/**", "**/migrations/**"] },
      {
        ...clear,
        when: "built",
        paths: known([path, "db/migrations/001.sql"]),
        approved: approval([{ kind: "path", text: "SRC/AUTH/Session.ts" }]),
      },
    );
    assert.equal(held.outcome, "held");
    assert.deepEqual(
      held.concerns.map((item) => item.about),
      ["db/migrations/001.sql"],
    );
    const same = concerns(rules, {
      ...clear,
      when: "built",
      paths: known(["SRC/AUTH/Session.ts"]),
      approved: approval([{ kind: "path", text: path }]),
    });
    assert.equal(same.outcome, "clear");
    const wrongKind = concerns(rules, {
      ...clear,
      paths: known([path]),
      approved: approval([{ kind: "word", text: path }]),
    });
    assert.equal(wrongKind.outcome, "question");
    const fresh = concerns(rules, {
      ...clear,
      when: "built",
      paths: known([path]),
      approved: approval([]),
    });
    assert.equal(fresh.outcome, "held");
    const cased = concerns(rules, {
      ...clear,
      paths: known(["SRC/AUTH/Session.ts"]),
    });
    assert.equal(cased.outcome, "question");
  });

  it("stores every concern, shortens display, and lets unread entries void only themselves", () => {
    const longPath = `src/auth/${"a".repeat(210)}.ts`;
    const long = {
      source: "rule" as const,
      kind: "path" as const,
      about: longPath,
      reason: "Protected path.",
    };
    const saved = storedConcern(long);
    assert.match(saved.text, /^sha256:[0-9a-f]{64}$/u);
    assert.equal(storedConcern({ ...long, about: longPath.toUpperCase() }).text, saved.text);
    const many = Array.from({ length: 40 }, (_, index) => `src/auth/file-${String(index)}.ts`);
    const result = concerns(
      { labels: [], paths: ["**/auth/**"], words: [] },
      {
        ...clear,
        paths: known([longPath, ...many]),
        approved: approval([
          { kind: "unread", text: "paths" },
          saved,
          ...many.map((text) => ({ kind: "path" as const, text })),
        ]),
      },
    );
    assert.equal(result.outcome, "clear");
    assert.equal(result.concerns.length, 0);
    const display = concerns(
      { labels: [], paths: ["**/auth/**"], words: [] },
      { ...clear, paths: known(many) },
    );
    assert.equal(display.concerns.length, 40);
    assert.equal(display.displayConcerns.length, 32);
    assert.equal(display.displayConcerns.at(-1)?.kind, "unread");
    assert.ok((display.displayConcerns[0]?.about.length ?? 200) < 200);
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
    neverDocumentation: known(["**/prompts/**"]),
    testTampered: known(false),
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
      [{ head: known("cannot-run") }, "not proven"],
      [{ base: known("cannot-run"), head: known("assertion-failed") }, "not proven"],
      [{ base: known("load-failed"), head: known("cannot-run") }, "not proven"],
      [{ base: known("cannot-run"), head: known("cannot-run") }, "not proven here"],
      [{ base: known("passed"), head: known("cannot-run") }, "not proven here"],
      [{ changedPaths: known(["docs/app.ts"]) }, "proven"],
      [{ changedPaths: known(["docs/guide.md", "docs/app.ts"]) }, "proven"],
      [{ changedPaths: known(["docs/guide.md", "docs/pic.png"]) }, "exempt"],
      [{ changedPaths: known(["src/notes.txt"]) }, "proven"],
      [{ changedPaths: known(["src/a.test.ts", "docs/guide.md"]) }, "exempt"],
      [{ changedPaths: known([".github/workflows/ci.yml", "README.md"]) }, "exempt"],
      [
        {
          changedPaths: known(["package.json", "docs/guide.md"]),
          dependencyApproval: known(true),
        },
        "exempt",
      ],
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
      [{ changedPaths: known(["public/index.html"]), base: known("passed") }, "not proven"],
      [{ test: known("") }, "not proven"],
      [{ base: unread() }, "not proven"],
    ];
    for (const [over, outcome] of cases)
      assert.equal(judgeProof(proof(over)).outcome, outcome, JSON.stringify(over.changedPaths));
    const dependency = judgeProof(proof({ changedPaths: known(["docs/package.json"]) }));
    assert.equal(dependency.outcome, "proven");
    const approved = judgeProof(
      proof({ changedPaths: known(["docs/package.json"]), dependencyApproval: known(true) }),
    );
    assert.equal(approved.outcome, "exempt");
    if (approved.outcome === "exempt") assert.equal(approved.class, "dependency");
    const tests = judgeProof(proof({ changedPaths: known(["src/a.test.ts", "docs/guide.md"]) }));
    assert.equal(tests.outcome, "exempt");
    if (tests.outcome === "exempt") assert.equal(tests.class, "tests");
    const ci = judgeProof(
      proof({ changedPaths: known([".github/workflows/ci.yml", "README.md"]) }),
    );
    assert.equal(ci.outcome, "exempt");
    if (ci.outcome === "exempt") assert.equal(ci.class, "ci");
    const withDocs = judgeProof(
      proof({
        changedPaths: known(["package.json", "docs/guide.md"]),
        dependencyApproval: known(true),
      }),
    );
    assert.equal(withDocs.outcome, "exempt");
    if (withDocs.outcome === "exempt") assert.equal(withDocs.class, "dependency");
    const picture = judgeProof(proof({ changedPaths: known(["docs/pic.PNG"]) }));
    assert.equal(picture.outcome, "exempt");
    if (picture.outcome === "exempt") assert.equal(picture.class, "documentation");
    for (const file of [
      "README.txt",
      "CHANGELOG-next.txt",
      "LICENSE.txt",
      "NOTICE.txt",
      "AUTHORS.txt",
      "docs/run.txt",
      "docs/notes.txt",
    ]) {
      const result = judgeProof(proof({ changedPaths: known([file]) }));
      assert.equal(result.outcome, "exempt", file);
    }
    for (const file of [
      "CMakeLists.txt",
      "requirements-dev.txt",
      "constraints.txt",
      "robots.txt",
      "docs/build.js",
      "prompts/plan.md",
    ]) {
      const result = judgeProof(proof({ changedPaths: known([file]) }));
      assert.equal(result.outcome, "proven", file);
    }
    assert.equal(
      judgeProof(proof({ changedPaths: known(["test/a.test.ts"]), testTampered: known(true) }))
        .outcome,
      "not proven",
    );
    assert.equal(
      judgeProof(proof({ changedPaths: known(["test/a.test.ts"]), testTampered: unread() }))
        .outcome,
      "not proven",
    );
    for (const file of [
      "AGENTS.md",
      "sub/CLAUDE.md",
      "GEMINI.MD",
      "SKILL.md",
      ".CURSORRULES",
      ".github/Copilot-Instructions.md",
      "nested/.claude/anything.ts",
      "nested/.cursor/rules/example.mdc",
    ]) {
      assert.equal(
        judgeProof(
          proof({
            changedPaths: known([file]),
            neverDocumentation: known([
              "**/AGENTS.md",
              "**/CLAUDE.md",
              "**/GEMINI.md",
              "**/SKILL.md",
              "**/.cursorrules",
              "**/.github/copilot-instructions.md",
              "**/.claude/**",
              "**/.cursor/rules/**",
            ]),
          }),
        ).outcome,
        "proven",
        file,
      );
    }
  });
});

describe("mayClose", () => {
  const close = (over: Partial<CloseFacts> = {}): CloseFacts => ({
    completion: known<"full" | "partial">("full"),
    outcome: known("built"),
    leftOut: known([]),
    parts: known([]),
    ...over,
  });

  it("closes only for built, with nothing left out and every part full and done", () => {
    const last = known([
      {
        number: 11,
        merged: known(true),
        carriesLine: false,
        completion: known<"full" | "partial">("full"),
        leftOut: known([]),
        nothingLeft: known(false),
      },
      {
        number: 12,
        merged: known(false),
        carriesLine: true,
        completion: known<"full" | "partial">("full"),
        leftOut: known([]),
        nothingLeft: known(false),
      },
    ]);
    const earlier = known([
      {
        number: 11,
        merged: known(false),
        carriesLine: false,
        completion: known<"full" | "partial">("full"),
        leftOut: known([]),
        nothingLeft: known(false),
      },
      {
        number: 12,
        merged: known(false),
        carriesLine: true,
        completion: known<"full" | "partial">("full"),
        leftOut: known([]),
        nothingLeft: known(false),
      },
    ]);
    const cases: readonly [Partial<CloseFacts>, boolean, "closing" | "refers to"][] = [
      [{}, true, "closing"],
      [{ outcome: known("no-change") }, false, "refers to"],
      [{ completion: known("partial") }, false, "refers to"],
      [{ completion: unread() }, false, "refers to"],
      [{ outcome: known("blocked") }, false, "refers to"],
      [{ outcome: known("too-large") }, false, "refers to"],
      [{ outcome: unread() }, false, "refers to"],
      [{ leftOut: known(["the migration"]) }, false, "refers to"],
      [{ leftOut: unread() }, false, "refers to"],
      [{ parts: last }, true, "closing"],
      [
        {
          parts: known([
            {
              number: 1,
              merged: unread(),
              carriesLine: false,
              completion: unread(),
              leftOut: unread(),
              nothingLeft: known(true),
            },
            {
              number: 2,
              merged: known(false),
              carriesLine: true,
              completion: known("full"),
              leftOut: known([]),
              nothingLeft: known(false),
            },
          ]),
        },
        true,
        "closing",
      ],
      [{ parts: earlier }, false, "refers to"],
      [{ parts: unread() }, false, "refers to"],
      [
        {
          parts: known([
            {
              number: 12,
              merged: unread(),
              carriesLine: true,
              completion: known<"full" | "partial">("full"),
              leftOut: known([]),
              nothingLeft: known(false),
            },
          ]),
        },
        true,
        "closing",
      ],
      [
        {
          parts: known([
            {
              number: 12,
              merged: unread(),
              carriesLine: false,
              completion: known<"full" | "partial">("full"),
              leftOut: known([]),
              nothingLeft: known(false),
            },
          ]),
        },
        false,
        "refers to",
      ],
    ];
    for (const [over, closing, words] of cases) {
      assert.deepEqual(
        { close: mayClose(close(over)).close, words: mayClose(close(over)).words },
        { close: closing, words },
      );
    }
    const noPullRequest = mayClose(
      close({
        parts: known([
          {
            number: 13,
            merged: known(false),
            carriesLine: false,
            completion: known("full"),
            leftOut: known([]),
            nothingLeft: known(true),
          },
          {
            number: 14,
            merged: known(false),
            carriesLine: true,
            completion: known("full"),
            leftOut: known([]),
            nothingLeft: known(false),
          },
        ]),
      }),
    );
    assert.equal(noPullRequest.close, true);
    assert.deepEqual(readCompletion("full"), known("full"));
    assert.deepEqual(readCompletion("partial"), known("partial"));
    for (const value of ["Full", "done", "", null, undefined])
      assert.equal(readCompletion(value).ok, false);
  });
});

describe("judgeRun", () => {
  const run = (over: Partial<RunFacts> = {}): RunFacts => ({
    outcome: known("built"),
    reasonGone: known(false),
    continued: known(false),
    issueOpen: known(true),
    newRound: known(false),
    savedAt: known(100),
    now: known(200),
    preservedWorkMs: 30_000,
    ...over,
  });

  it("publishes only a built run, and continues other saved work once when the reason is gone", () => {
    const cases: readonly [Partial<RunFacts>, string][] = [
      [{}, "publish"],
      [{ outcome: known("built"), reasonGone: known(false), continued: known(true) }, "publish"],
      [{ outcome: known("blocked") }, "keep"],
      [{ outcome: known("too-large") }, "keep"],
      [{ outcome: known("blocked"), preservedWorkMs: Number.NaN }, "keep"],
      [{ outcome: known("no-change") }, "release"],
      [{ outcome: known("blocked"), reasonGone: known(true) }, "continue"],
      [{ outcome: known("too-large"), reasonGone: known(true) }, "continue"],
      [{ outcome: known("no-change"), reasonGone: known(true) }, "continue"],
      [{ outcome: known("blocked"), reasonGone: known(true), continued: known(true) }, "release"],
      [{ outcome: known("blocked"), reasonGone: unread() }, "keep"],
      [{ outcome: known("no-change"), reasonGone: known(true), continued: unread() }, "release"],
      [{ outcome: unread() }, "no result"],
    ];
    for (const [over, outcome] of cases) {
      const ruling = judgeRun(run(over));
      assert.equal(ruling.outcome, outcome);
      if (over.outcome?.ok === true && over.outcome.value !== "built") {
        assert.notEqual(ruling.outcome, "publish");
      }
    }
    const blocked: RunOutcome = "blocked";
    assert.equal(judgeRun(run({ outcome: known(blocked) })).outcome, "keep");
  });

  it("keeps blocked and too-large saved work until its round, issue, or retention ends", () => {
    const cases: readonly [Partial<RunFacts>, string][] = [
      [{ outcome: known("blocked") }, "keep"],
      [{ outcome: known("too-large") }, "keep"],
      [{ outcome: known("blocked"), issueOpen: known(false) }, "release"],
      [{ outcome: known("too-large"), newRound: known(true) }, "release"],
      [{ outcome: known("blocked"), now: known(30_100) }, "release"],
      [{ outcome: known("blocked"), issueOpen: unread() }, "keep"],
    ];
    for (const [over, outcome] of cases) assert.equal(judgeRun(run(over)).outcome, outcome);
  });
});

describe("commentBrief", () => {
  const comment = (
    id: string,
    role: AccountRole["role"],
    included: boolean,
    lastEditor: BriefComment["lastEditor"] = { state: "never edited" },
  ): BriefComment => ({
    id,
    by: known({ accountId: "1001", role }),
    lastEditor,
    included,
  });

  it("names maintainer comments left out, and takes instructions only from maintainers", () => {
    const ruling = commentBrief([
      comment("10", "maintainer", true),
      comment("11", "maintainer", false),
      comment("12", "contributor", true),
      { id: "13", by: unread(), lastEditor: { state: "unread" }, included: true },
    ]);
    assert.deepEqual(ruling.instructions, ["10"]);
    assert.deepEqual(ruling.leftOut, ["11", "13"]);
    assert.match(ruling.reason, /11, 13/u);
  });

  it("requires a maintainer author and a maintainer last editor", () => {
    const ruling = commentBrief([
      comment("20", "maintainer", true, {
        state: "account",
        account: known({ accountId: "1002", role: "maintainer" }),
      }),
      comment("21", "maintainer", true, {
        state: "account",
        account: known({ accountId: "2002", role: "contributor" }),
      }),
      comment("22", "contributor", true, {
        state: "account",
        account: known({ accountId: "1002", role: "maintainer" }),
      }),
      comment("23", "maintainer", true, { state: "unread" }),
    ]);
    assert.deepEqual(ruling.instructions, ["20"]);
  });
});

describe("judgeAttempt", () => {
  const attempt = (over: Partial<AttemptFacts> = {}): AttemptFacts => ({
    cancelled: known(false),
    failedAttempts: 0,
    maxAttempts: 2,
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
    const exhausted = judgeAttempt(
      attempt({ failedAttempts: 2, maxAttempts: 2, failed: known("Failure B") }),
    );
    assert.equal(exhausted.outcome, "stop");
  });
});

describe("judgeParts", () => {
  const part = (number: number, over: Partial<PartLink> = {}): PartLink => ({
    number,
    built: known(false),
    merged: known(false),
    failed: known(false),
    nothingLeft: known(false),
    planOnBaseMove: known({ outcome: "keep", reason: "Plan remains usable." }),
    result: known("none"),
    ...over,
  });

  it("waits for a part it cannot read, and builds nothing behind it", () => {
    for (const over of [
      { result: unread() },
      { failed: unread() },
      { merged: unread() },
      { built: unread() },
      { nothingLeft: unread() },
    ] satisfies Partial<PartLink>[]) {
      const rows = judgeParts([part(1, over), part(2)]);
      assert.deepEqual(
        rows.map((row) => [row.outcome, row.notice]),
        [
          ["wait", false],
          ["wait", false],
        ],
      );
    }
    const after = judgeParts([part(1, { failed: known(true) }), part(2, { result: unread() })]);
    assert.deepEqual(
      after.map((row) => row.outcome),
      ["stop", "stop"],
    );
  });

  it("builds in order, plans again on a new base, and stops the rest after a failure", () => {
    const first = judgeParts([part(1), part(2)]);
    assert.deepEqual(
      first.map((row) => row.outcome),
      ["build", "wait"],
    );
    assert.equal(first[1]?.blocks, false);
    const again = judgeParts([
      part(1, { merged: known(true) }),
      part(2, {
        planOnBaseMove: known({ outcome: "plan again", reason: "The plan evidence changed." }),
      }),
    ]);
    assert.deepEqual(
      again.map((row) => row.outcome),
      ["done", "plan again"],
    );
    const stored = judgeParts([
      part(1, {
        built: known(true),
        planOnBaseMove: known({ outcome: "plan again", reason: "Base evidence changed." }),
      }),
    ]);
    assert.equal(stored[0]?.outcome, "check again");
    const stopped = judgeParts([part(1, { failed: known(true) }), part(2), part(3)]);
    assert.deepEqual(
      stopped.map((row) => [row.outcome, row.notice]),
      [
        ["stop", true],
        ["stop", false],
        ["stop", false],
      ],
    );
    assert.match(stopped[0]?.reason ?? "", /the rest stops/u);
    const unreadBase = judgeParts([part(1, { planOnBaseMove: unread() })]);
    assert.equal(unreadBase[0]?.outcome, "wait");
    const done = judgeParts([part(1, { nothingLeft: known(true) }), part(2)]);
    assert.deepEqual(
      done.map(({ outcome }) => outcome),
      ["done", "build"],
    );
    for (const [result, expected] of [
      ["no-change/partial", "no-change/partial"],
      ["blocked", "blocked"],
      ["too-large", "too-large"],
    ] as const) {
      const stoppedResult = judgeParts([part(1, { result: known(result) }), part(2)]);
      assert.equal(stoppedResult[0]?.outcome, expected);
      assert.equal(stoppedResult[0]?.notice, true);
      assert.equal(stoppedResult[1]?.outcome, "stop");
    }
  });

  it("terminates every three-part result combination with work, completion, or one notice", () => {
    const results = [
      "none",
      "built",
      "no-change/full",
      "no-change/partial",
      "blocked",
      "too-large",
    ] as const;
    for (const first of results) {
      for (const second of results) {
        for (const third of results) {
          const rows = judgeParts([
            part(1, { result: known(first), nothingLeft: known(first === "no-change/full") }),
            part(2, { result: known(second), nothingLeft: known(second === "no-change/full") }),
            part(3, { result: known(third), nothingLeft: known(third === "no-change/full") }),
          ]);
          assert.equal(rows.length, 3);
          assert.equal(
            rows.some((row) => row.notice),
            [first, second, third].some(
              (result) =>
                result === "no-change/partial" || result === "blocked" || result === "too-large",
            ),
          );
          assert.equal(
            rows.every((row) => row.outcome !== "wait" || row.number > 1),
            true,
          );
          assert.equal(rows[0]?.outcome === "wait", false);
        }
      }
    }
  });
});

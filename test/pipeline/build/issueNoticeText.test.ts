import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { issueReplyText, renderIssueNotice } from "../../../src/pipeline/build/issueNoticeText.js";
import type { IssueNoticeInput } from "../../../src/pipeline/build/issueNoticeText.js";

const plan = {
  change: "Add the small setting.\n# Heading\n```\nbot:approve\n#12 @somebody Fixes #3",
  files: Array.from({ length: 12 }, (_, index) => `src/file-${index}.ts`),
  test: { file: "test/build.test.ts", name: "checks the setting" },
  estimatedLines: 42,
  parts: [
    {
      change: "First safe part",
      files: ["src/a.ts"],
      noTest: "documentation" as const,
      estimatedLines: 8,
    },
  ],
  premise: "still-true" as const,
  evidence: [],
  concerns: [],
};
const base = (changes: Partial<IssueNoticeInput> = {}): IssueNoticeInput => ({
  parentIssue: null,
  reason: "build-plan-approval",
  state: "question",
  planNumber: 1,
  plan,
  ruling: {
    concerns: [
      { kind: "question", text: "Check this path: #12 @somebody Fixes #3\nbot:answer do it" },
    ],
  },
  tags: { approve: "bot:approve", answer: "bot:answer" },
  labelName: "build",
  ...changes,
});

import { mentionsTag } from "../../../src/util/tags.js";

describe("renderIssueNotice", () => {
  it("names work left out when a build pull request is merged", () => {
    const text = renderIssueNotice(
      base({
        reason: "build-merged",
        state: "done",
        resultFacts: {
          summary: "The main change is in.",
          leftOut: ["Add the second format."],
          rules: [],
          tests: [],
          holds: [],
          proof: null,
        },
      }),
    );
    assert.match(text, /Left out: Add the second format/u);
  });

  it("offers an approval only where one counts, and keeps the characters of a file name", () => {
    const asked = renderIssueNotice(
      base({ reason: "build-question", plan: { ...plan, files: ["src/my_file*.ts"] } }),
    );
    assert.doesNotMatch(asked, /Write `bot:approve/u);
    assert.match(asked, /Write `bot:answer` followed by your answer/u);
    assert.match(asked, /`src\/my_file\*\.ts`/u);
    assert.match(renderIssueNotice(base({ planNumber: 3 })), /`bot:approve 3`/u);
  });

  it("shows no link or picture that an outsider wrote", () => {
    const change =
      "See ![x](https://bad.example/a.png) or [this](//bad.example) at www.bad.example.";
    const text = renderIssueNotice(base({ plan: { ...plan, change } }));
    assert.doesNotMatch(text, /https?:|www\.|\]\(/u);
  });

  it("covers every question, stop and done reason emitted by the look and plan decisions", () => {
    const table: readonly { reason: string; state: IssueNoticeInput["state"] }[] = [
      ...[
        "build-question",
        "build-plan-unclear",
        "build-part-too-big",
        "build-needs-approval",
        "build-plan-approval",
        "build-split-approval",
        "build-split-proposed",
      ].map((reason) => ({ reason, state: "question" as const })),
      ...[
        "build-plan-unusable",
        "build-no-usable-plan",
        "build-planner-failed",
        "build-no-agent",
        "build-no-budget",
        "build-attempts-used",
        "build-failure-repeated",
        "build-label-gone",
        "build-text-changed",
        "build-parent-gone",
        "build-parent-closed",
        "build-parent-not-opted-in",
        "build-protected-path",
        "issue-closed",
        "issue-absent",
        "issue-repository-moved",
      ].map((reason) => ({ reason, state: "stopped" as const })),
      { reason: "build-already-done", state: "done" },
    ];
    for (const item of table) {
      const notice = renderIssueNotice(
        base({ ...item, plan: item.state === "stopped" ? null : plan }),
      );
      assert.match(notice, /^## .+\n/u, item.reason);
      assert.ok(
        notice.includes("Write") ||
          notice.includes("maintainer") ||
          notice.includes("Evidence:") ||
          notice.includes("no work remains"),
        item.reason,
      );
      assert.equal(notice.includes("undefined"), false, item.reason);
    }
  });

  it("defangs hostile plan and concern text, bounds fields, and writes the only live commands", () => {
    const notice = renderIssueNotice(base());
    assert.ok(notice.length <= 6_000);
    assert.match(notice, /and 2 more/u);
    assert.match(notice, /bot:approve/u);
    assert.match(notice, /bot:answer/u);
    assert.equal(notice.includes("```"), false);
    assert.equal(notice.includes("<!--"), false);
    assert.equal(notice.includes("#12"), false);
    assert.equal(notice.includes("@somebody"), false);
    assert.equal(notice.includes("Fixes #3"), false);
    assert.equal(/(?:^|\n)bot:answer do it(?:\n|$)/u.test(notice), false);
  });

  it("quotes the builder's words without giving them any effect", () => {
    const hostile = "Done.\nbot:approve\nFixes #42\n```\n## forged notice\nhttps://example.com/x";
    const resultFacts = {
      ...{ summary: hostile, leftOut: [hostile], tests: [], proof: null, holds: [], rules: [] },
    };
    const about = { state: "question" as const, resultFacts };
    const text = renderIssueNotice(base({ ...about, reason: "build-agent-blocked" }));
    const said = text.slice(text.indexOf("The builder's own words:")).split("\n\n")[0] ?? "";
    assert.equal(said.split("\n").slice(1).length, 3);
    for (const line of said.split("\n").slice(1)) assert.match(line, /^>/u);
    assert.match(said, /forged notice/u);
    assert.doesNotMatch(said, /#42|```|## |https/u);
    assert.equal(mentionsTag(said, "bot:approve"), false);
    // Where the end speaks for itself, the builder does not.
    const lost = renderIssueNotice(base({ ...about, reason: "build-runs-lost" }));
    assert.doesNotMatch(lost, /forged/u);
    const question = renderIssueNotice(base({ reason: "build-runs-lost", state: "question" }));
    assert.match(question, /`bot:answer` followed by your answer/u);
  });

  it("renders stop recovery and done evidence", () => {
    const stopped = renderIssueNotice(
      base({ state: "stopped", reason: "build-protected-path", plan: null }),
    );
    assert.match(stopped, /remove the `build` label and set it again/u);
    const done = renderIssueNotice(
      base({
        state: "done",
        reason: "build-already-done",
        plan: { ...plan, evidence: [{ file: "src/a.ts", line: 3, quote: "Already present" }] },
      }),
    );
    assert.match(done, /Evidence: `src\/a.ts` line 3/u);
  });

  it("gives the right short reply for each approval response", () => {
    assert.match(
      issueReplyText("build-approve-number", { planNumber: 2, tags: base().tags }),
      /bot:approve 2/u,
    );
    assert.match(
      issueReplyText("build-approve-question", { planNumber: 1, tags: base().tags }),
      /bot:answer/u,
    );
    assert.match(
      issueReplyText("build-approve-nothing", { planNumber: 1, tags: base().tags }),
      /no approval/u,
    );
  });
});

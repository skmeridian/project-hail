import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { decidePlan } from "../../../src/pipeline/build/decidePlan.js";
import type { DecidePlanInput } from "../../../src/pipeline/build/decidePlan.js";
import type { PlanAnswer } from "../../../src/pipeline/types.js";

const digest = "a".repeat(64);
const basePlan: PlanAnswer = {
  change: "Add the behavior.",
  files: ["src/widget.ts"],
  test: { file: "test/widget.test.ts", name: "checks the behavior" },
  estimatedLines: 5,
  parts: [],
  premise: "still-true",
  evidence: [],
  concerns: [],
};
const input = (over: Partial<DecidePlanInput> = {}): DecidePlanInput => ({
  plan: basePlan,
  files: [
    { path: "src/widget.ts", kind: "absent", confined: true },
    { path: "test/widget.test.ts", kind: "absent", confined: true },
    { path: "docs/rules.md", kind: "text", text: "A protected path exists.\n", confined: true },
  ],
  protectedPaths: [".github/**"],
  concernRules: { labels: [], paths: [], words: [] },
  issueText: "Please add the behavior.",
  labels: { ok: true, value: [] },
  planDigest: digest,
  approval: null,
  rules: {
    maxChangedLines: 10,
    maxFiles: 2,
    maxShare: 1,
    maxParts: 4,
    whenTooBig: "split",
    splitNotice: "none",
    approval: { mode: "never", labels: [] },
  },
  isPart: false,
  ...over,
});
const part = (name: string) => ({
  change: `Change ${name}.`,
  files: [`src/${name}.ts`],
  test: { file: `test/${name}.test.ts`, name: `checks ${name}` },
  estimatedLines: 4,
});

describe("decidePlan", () => {
  const cases: readonly [string, Partial<DecidePlanInput>, string, string][] = [
    ["ready", {}, "ready", "build-planned"],
    [
      "approval",
      { rules: { ...input().rules, approval: { mode: "always", labels: [] } } },
      "question",
      "build-plan-approval",
    ],
    [
      "split",
      {
        plan: {
          change: basePlan.change,
          files: ["src/one.ts", "src/two.ts"],
          noTest: "documentation",
          estimatedLines: 20,
          parts: [part("one"), part("two")],
          premise: "still-true",
          evidence: [],
          concerns: [],
        },
        files: [
          ...input().files,
          { path: "src/one.ts", kind: "absent", confined: true },
          { path: "src/two.ts", kind: "absent", confined: true },
          { path: "test/one.test.ts", kind: "absent", confined: true },
          { path: "test/two.test.ts", kind: "absent", confined: true },
        ],
      },
      "split",
      "build-split",
    ],
    [
      "ask before split",
      {
        plan: { ...basePlan, estimatedLines: 20 },
        rules: { ...input().rules, whenTooBig: "ask" },
      },
      "question",
      "build-split-approval",
    ],
    [
      "proposal",
      {
        plan: { ...basePlan, estimatedLines: 20 },
        rules: { ...input().rules, whenTooBig: "propose" },
      },
      "question",
      "build-split-proposed",
    ],
    [
      "protected changed path",
      {
        plan: { ...basePlan, files: [".github/check.yml"] },
        files: [
          { path: ".github/check.yml", kind: "text", text: "check", confined: true },
          { path: "test/widget.test.ts", kind: "absent", confined: true },
        ],
        protectedPaths: [".github/**"],
      },
      "stopped",
      "build-protected-path",
    ],
    [
      "already done",
      {
        plan: {
          change: "nothing to change",
          files: [],
          estimatedLines: 0,
          premise: "already-done",
          evidence: [{ file: "docs/rules.md", line: 1, quote: "A protected path exists." }],
          parts: [],
          concerns: [],
        },
      },
      "done",
      "build-already-done",
    ],
    [
      "question",
      { plan: { ...basePlan, question: "Which behavior?" } },
      "question",
      "build-question",
    ],
    ["concern", { plan: { ...basePlan, concerns: ["legal"] } }, "question", "build-needs-approval"],
    [
      "unclear rules",
      { rules: { ...input().rules, maxChangedLines: 0 } },
      "question",
      "build-plan-unclear",
    ],
    [
      "part too big",
      { plan: { ...basePlan, estimatedLines: 20 }, isPart: true },
      "question",
      "build-part-too-big",
    ],
    [
      "unusable unsafe path",
      { plan: { ...basePlan, files: ["../outside.ts"] } },
      "unusable",
      "build-plan-unusable",
    ],
  ];

  it("maps each ruling to one stable issue result", () => {
    for (const [name, over, state, code] of cases) {
      const result = decidePlan(input(over));
      assert.equal(result.kind === "unusable" ? result.kind : result.state, state, name);
      assert.equal(result.code, code, name);
      assert.doesNotMatch(
        result.sentence,
        /src\/widget|outside\.ts|Add the behavior|Which behavior/u,
      );
    }
  });

  it("does not stop when a protected path is only quoted", () => {
    const result = decidePlan(
      input({
        plan: {
          ...basePlan,
          evidence: [{ file: "docs/rules.md", line: 1, quote: "A protected path exists." }],
        },
        protectedPaths: ["docs/**"],
      }),
    );
    assert.equal(result.kind, "land");
    assert.equal(result.code, "build-planned");
  });

  it("asks about an agent concern and a configured word in issue text", () => {
    const agent = decidePlan(input({ plan: { ...basePlan, concerns: ["legal"] } }));
    assert.equal(agent.code, "build-needs-approval");
    assert.deepEqual(agent.kind === "land" ? agent.concerns : [], [
      { kind: "question", text: "legal" },
    ]);
    const configured = decidePlan(
      input({
        concernRules: { labels: [], paths: [], words: ["budget"] },
        issueText: "Review the budget.",
      }),
    );
    assert.equal(configured.code, "build-needs-approval");
  });
});

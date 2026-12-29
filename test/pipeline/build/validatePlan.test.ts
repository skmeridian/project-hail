import assert from "node:assert/strict";
import test from "node:test";
import type { PlanHostFacts } from "../../../src/pipeline/build/validatePlan.js";
import type { PlanAnswer } from "../../../src/pipeline/types.js";
import { readPlanFiles, validatePlan } from "../../../src/pipeline/build/validatePlan.js";

const plan: PlanAnswer = {
  change: "Add a small behavior.",
  files: ["src/feature.ts"],
  test: { file: "test/feature.test.ts", name: "checks the behavior" },
  estimatedLines: 8,
  parts: [],
  premise: "partly-done",
  evidence: [{ file: "docs/guide.md", line: 2, quote: "Existing behavior." }],
  concerns: [],
};

const host: PlanHostFacts = {
  files: [
    { path: "src/feature.ts", kind: "absent", confined: true },
    { path: "test/feature.test.ts", kind: "absent", confined: true },
    {
      path: "docs/guide.md",
      kind: "text",
      text: "Title\r\nExisting behavior.\r\n",
      confined: true,
    },
  ],
  protectedPaths: [".github/workflows/check.yml"],
};

test("checks exact evidence at its stated line with CRLF normalization", () => {
  const evidence = plan.evidence[0];
  assert.ok(evidence);
  assert.deepEqual(validatePlan(plan, host).refusalReasons, []);
  const holds = (patch: Partial<typeof evidence>, files = host.files) => {
    const read = validatePlan(
      { ...plan, evidence: [{ ...evidence, ...patch }] },
      { ...host, files },
    ).facts.evidence;
    return read.ok ? read.value.holds : "unread";
  };
  assert.equal(holds({}), true);
  assert.equal(holds({ line: 1 }), false);
  assert.equal(holds({ quote: "Forged." }), false);
  const file = (fact: object) => [
    ...host.files.filter(({ path }) => path !== evidence.file),
    { path: evidence.file, kind: "text" as const, confined: true, ...fact },
  ];
  assert.equal(holds({}, file({ text: "a\n    Existing behavior.  \n" })), true, "indented code");
  assert.equal(holds({}, file({ kind: "unreadable" })), "unread");
});

test("accepts a split plan in the form the prompt asks for, and counts its tests", () => {
  const part = (name: string) => ({
    change: `Part ${name}.`,
    files: [`src/${name}.ts`],
    test: { file: `test/${name}.test.ts`, name: `checks ${name}` },
    estimatedLines: 5,
  });
  const split = { ...plan, files: ["src/a.ts", "src/b.ts"], parts: [part("a"), part("b")] };
  const absent = ["src/a.ts", "src/b.ts", "test/a.test.ts", "test/b.test.ts"].map(
    (path) => ({ path, kind: "absent", confined: true }) as const,
  );
  const { facts, refusalReasons } = validatePlan(split, {
    ...host,
    files: [...host.files, ...absent],
  });
  assert.deepEqual(refusalReasons, []);
  assert.deepEqual(facts.files, { ok: true, value: 5 }, "two files and three tests");
  assert.deepEqual(facts.parts.ok && facts.parts.value.map(({ files }) => files), [2, 2]);
});

test("leaves a plan that is too big to the rule that splits it", () => {
  const big = { ...plan, estimatedLines: 90_000 };
  assert.deepEqual(validatePlan(big, host).refusalReasons, []);
});

test("finds a rule of several lines, and refuses one that is not there", () => {
  const refusals = (quote: string) =>
    validatePlan({ ...plan, question: "May I?", rule: { file: "docs/guide.md", quote } }, host)
      .refusalReasons.length;
  assert.equal(refusals("Title\nExisting behavior."), 0);
  assert.equal(refusals("Title\nOther."), 1);
  const lost: PlanHostFacts = {
    ...host,
    files: [{ path: "docs/rules.md", kind: "unreadable", confined: true }, ...host.files],
  };
  const rule = { file: "docs/rules.md", quote: "Title" };
  const checked = validatePlan({ ...plan, question: "May I?", rule }, lost);
  assert.deepEqual([checked.refusalReasons, checked.unread], [[], ["docs/rules.md"]]);
});

test("reads each distinct base path through the injected reader", async () => {
  const seen: string[] = [];
  const files = await readPlanFiles(
    {
      read: (path) => {
        seen.push(path);
        return Promise.resolve({ path, kind: "absent", confined: true });
      },
    },
    ["src/feature.ts", "src/feature.ts", "test/feature.test.ts"],
  );
  assert.deepEqual(seen, ["src/feature.ts", "test/feature.test.ts"]);
  assert.equal(files.length, 2);
});

test("refuses unconfined and protected paths, and parts outside the plan", () => {
  const escaped: PlanHostFacts = {
    ...host,
    files: [...host.files, { path: "src/link.ts", kind: "unreadable", confined: false }],
  };
  assert.match(
    validatePlan({ ...plan, files: ["src/link.ts"] }, escaped).refusalReasons.join(" "),
    /leaves checkout/u,
  );
  assert.match(
    validatePlan({ ...plan, files: ["src/new.ts"] }, host).refusalReasons.join(" "),
    /was not checked/u,
  );
  const guarded = ".github/workflows/check.yml";
  const facts: PlanHostFacts = {
    ...host,
    files: [...host.files, { path: guarded, kind: "text", text: "on: push", confined: true }],
  };
  const touches = (patch: Partial<PlanAnswer>) =>
    validatePlan({ ...plan, ...patch }, facts).facts.protectedPath;
  assert.deepEqual(touches({ files: [guarded] }), { ok: true, value: true });
  const quoted = { evidence: [{ file: guarded, line: 1, quote: "on: push" }] };
  assert.deepEqual(touches(quoted), { ok: true, value: false }, "quoting it changes nothing");
  assert.match(
    validatePlan(
      {
        ...plan,
        parts: [
          { change: "Part", files: ["docs/guide.md"], noTest: "documentation", estimatedLines: 1 },
        ],
      },
      host,
    ).refusalReasons.join(" "),
    /outside the plan/u,
  );
});

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createBuildCheckPorts } from "../../../src/pipeline/handlers/buildCheckPorts.js";
import type { BuildCheckPortOptions } from "../../../src/pipeline/handlers/buildCheckPorts.js";

const DIGEST = "d".repeat(64);
const unused = (): never => {
  throw new Error("not asked here");
};
const checkout: BuildCheckPortOptions["checkout"] = {
  ...{ measure: unused, judge: unused, runChecks: unused, proveTests: unused },
  ...{ changed: unused, textAt: unused },
};

function ports(options: Partial<BuildCheckPortOptions> = {}) {
  return createBuildCheckPorts({
    ...{ checkout, approval: null, planDigest: DIGEST, planText: "Change the price." },
    rules: { labels: [], paths: ["src/pay/**"], words: ["price"] },
    ...{ neverDocumentation: ["**/prompts/**"], isTestFile: () => true },
    labels: () => Promise.resolve({ ok: true, value: [] }),
    ...{ maxChangedLines: 100, signal: new AbortController().signal },
    ...options,
  });
}
const PATHS = ["src/pay/card.ts", ".GitHub/workflows/ci.yml", "src/other.ts"];

describe("build check ports", () => {
  it("hold for a changed path or a word that asks for a person, and name it", async () => {
    assert.deepEqual(await ports().holds(PATHS), [
      {
        kind: "concern",
        text: "It touches a path the repository asks about first. (src/pay/card.ts)",
      },
      { kind: "concern", text: "The text has a word the repository asks about first. (price)" },
    ]);
    assert.deepEqual(await ports({ planText: "Tidy up." }).holds(["src/other.ts"]), []);
  });

  it("hold for a label that was set while the build ran, and when the labels cannot be read", async () => {
    const rules = { labels: ["ask-first"], paths: [], words: [] };
    const given = { rules, planText: "" };
    const set = ports({
      ...given,
      labels: () => Promise.resolve({ ok: true, value: ["Ask-First"] }),
    });
    assert.equal((await set.holds(["src/other.ts"])).length, 1);
    const unread = ports({ ...given, labels: () => Promise.resolve({ ok: false }) });
    assert.equal((await unread.holds(["src/other.ts"])).length, 1);
    assert.deepEqual(await ports(given).holds(["src/other.ts"]), []);
  });

  it("do not hold for what a maintainer approved with exactly this plan", async () => {
    const approval = {
      digest: DIGEST,
      concerns: [
        { kind: "path", text: "src/pay/card.ts" },
        { kind: "word", text: "price" },
      ],
    } as const;
    assert.deepEqual(await ports({ approval }).holds(PATHS), []);
    const more = await ports({ approval }).holds([...PATHS, "src/pay/bank.ts"]);
    assert.deepEqual(
      more.map(({ text }) => text.includes("bank.ts")),
      [true],
    );
    const other = { ...approval, digest: "e".repeat(64) };
    assert.equal((await ports({ approval: other }).holds(PATHS)).length, 2, "another plan");
  });

  it("hold when there are more paths than can be looked at", async () => {
    const many = Array.from({ length: 1001 }, (_, at) => `docs/${String(at)}.md`);
    const holds = await ports({ planText: "" }).holds(many);
    assert.ok(holds.some(({ kind }) => kind === "concern"));
  });

  it("pass on the facts around the proof", async () => {
    assert.deepEqual(await ports().surroundings(["prompts/a.md"]), {
      changedPaths: { ok: true, value: ["prompts/a.md"] },
      dependencyApproval: { ok: true, value: false },
      neverDocumentation: { ok: true, value: ["**/prompts/**"] },
      testTampered: { ok: true, value: false },
    });
  });
});

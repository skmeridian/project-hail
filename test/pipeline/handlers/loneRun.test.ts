import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { judgeLoneRuns } from "../../../src/pipeline/handlers/loneRun.js";
import type { LoneRun } from "../../../src/pipeline/handlers/loneRun.js";

const passed: LoneRun = { kind: "passed" };
const failed: LoneRun = { kind: "failed" };
const onBase: LoneRun = { kind: "fails-on-base" };
const unknown: LoneRun = { kind: "unknown", gap: "not-finished" };

describe("judgeLoneRuns", () => {
  const judge = (...runs: LoneRun[]) =>
    judgeLoneRuns(runs.map((run, n) => ({ run, test: { file: `${String(n)}.test.ts` } })));

  it("lets one failure of its own decide, and one open answer keep the rest open", () => {
    assert.deepEqual(judge(passed, unknown, failed), {
      ...{ result: failed, test: { file: "2.test.ts" } },
    });
    assert.deepEqual(judge(passed, onBase, unknown).result, unknown);
    assert.deepEqual(judge(passed, onBase).result, onBase);
  });

  it("says passed only when every test passed, and names none then", () => {
    assert.deepEqual(judge(passed, passed), { result: passed });
  });

  it("knows nothing without a run", () => {
    assert.equal(judge().result.kind, "unknown");
  });
});

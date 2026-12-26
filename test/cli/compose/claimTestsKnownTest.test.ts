import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { claimRig, reads, READS_SOURCE, suite, TEST } from "./claimTests.support.js";

describe("the claim test runner: a test the base branch has", () => {
  const { beforeOf, observe, started } = claimRig();

  it("refutes a claim whose test fails at the commit and not on the base", async () => {
    const base = { "src/a.txt": "fixed\n", [TEST]: READS_SOURCE };
    const { run } = await observe({ "src/a.txt": "broken\n" }, { base });
    assert.deepEqual(run, { kind: "failed", testsRun: 1 });
    assert.equal(started.length, 2, "the base was asked as well");
  });

  it("tells a test that passed all along from one the pull request had broken", async () => {
    assert.equal(await beforeOf({ "src/b.txt": "x\n" }, { [TEST]: reads("topic") }), false);
    const base = { "src/a.txt": "good\n", [TEST]: reads("good") };
    assert.equal(await beforeOf({ "src/a.txt": "good again\n" }, base), true);
  });

  it("does not blame the fixer for a test that fails on the base too", async () => {
    const base = { "src/a.txt": "wrong\n", [TEST]: READS_SOURCE };
    const { run } = await observe({ "src/a.txt": "still wrong\n" }, { base });
    assert.deepEqual(run, {
      ...{ kind: "infra-error", detail: "the test fails on the base branch too" },
    });
  });

  it("does not accept a commit the base already has", async () => {
    const base = { [TEST]: suite("") };
    const seen = await observe({ "src/b.txt": "x\n" }, { base, claimBase: true });
    assert.equal(seen.shaOnBranch, false);
    assert.deepEqual(started, []);
  });
});

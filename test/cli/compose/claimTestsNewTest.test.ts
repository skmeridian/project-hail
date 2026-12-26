import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { claimRig, command, reads, SETTINGS, suite, TEST } from "./claimTests.support.js";

describe("the claim test runner: a test that came with the fix", () => {
  const { beforeOf, observe } = claimRig();

  it("runs a test the fixer added on the old code too, where it must fail", async () => {
    assert.equal(await beforeOf({ "src/a.txt": "new\n", [TEST]: reads("new") }), true);
    assert.equal(await beforeOf({ "src/a.txt": "new\n", [TEST]: suite("") }), false);
    // Its helper goes with it: the test fails for want of the fix, not of its own files.
    const helped = `import { ok } from "./help.mjs";\n${suite("ok();")}`;
    const help = { "test/help.mjs": "export const ok = () => undefined;\n", [TEST]: helped };
    assert.equal(await beforeOf({ "src/a.txt": "new\n", ...help }), false);
  });

  it("counts a file the runner reports as failed to load, and nothing less, as failing", async () => {
    const files = {
      "src/lib.mjs": "export const added = () => 1;\n",
      [TEST]: `import { added } from "../src/lib.mjs";\n${suite("assert.equal(added(), 1);")}`,
    };
    // Used by the product as well, or the push policy takes it for a helper of the tests.
    const base = {
      "src/lib.mjs": "export const other = 1;\n",
      "src/main.mjs": 'import "./lib.mjs";\n',
    };
    assert.equal(await beforeOf(files, base), true);
    // The setup works only with the fix, so on the old code nothing ran at all.
    const setup = [command("prepare", ["-e", "require('fs').readFileSync('src/new.txt')"])];
    const { run } = await observe(
      { "src/new.txt": "x\n", [TEST]: suite("") },
      { settings: { ...SETTINGS, setup } },
    );
    assert.deepEqual(run, { kind: "passed", testsRun: 1, failedBefore: null });
  });

  it("proves nothing with a test that exists neither at the start head nor on the base", async () => {
    // The file loads everywhere, but registers the test only where the fix is.
    const body = suite("").replace('test("counts"', 'if (existsSync("src/new.txt")) test("counts"');
    const seen = await observe({ "src/new.txt": "x\n", [TEST]: body });
    assert.deepEqual(seen.run, { kind: "passed", testsRun: 1, failedBefore: null });
  });
});

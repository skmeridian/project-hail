import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import type { CheckCommand } from "../../../src/cli/compose/checkCopy.js";
import type { FixCheckSettings } from "../../../src/cli/compose/fixChecks.js";
import { checkRig, INSTALL, js, READS, UNFIXED } from "./fixChecks.support.js";

describe("a failed check with a report of its tests", () => {
  const { check, started, root } = checkRig();

  /**
   * A command that writes a report of its tests and fails when one failed.
   * `tests` is JavaScript that fills `t`, name to whether it passed; `fixed`
   * tells whether the fix is there.
   */
  const suite = (name: string, tests: string, timeoutMs?: number): CheckCommand => {
    const code = `const fs = require("fs"); const fixed = fs.readFileSync("src/a.txt", "utf8") === "fixed\\n"; const t = {}; ${tests}; const cases = Object.entries(t).map(([n, ok]) => '<testcase name="' + n + '" file="' + process.cwd() + '/test/a.test.ts">' + (ok ? "" : "<failure/>") + "</testcase>"); fs.writeFileSync(process.argv[1], "<testsuite>" + cases.join("") + "</testsuite>"); if (Object.values(t).includes(false)) process.exit(1);`;
    const { run, ...rest } = js(name, code, timeoutMs);
    return { ...rest, run: [...run, "{report}"], report: "junit" };
  };
  const checkProved = (settings: Partial<FixCheckSettings>, testName = "counts") =>
    check(settings, undefined, undefined, undefined, undefined, [
      { test: "test/a.test.ts", testName },
    ]);
  const OLD = "test/a.test.ts > red";

  it("lets a fix through when only tests fail that fail without it too, and the fix is proved", async () => {
    const unit = suite("unit", "t.red = false; t.counts = fixed");
    const old = [{ command: "unit", names: [OLD], count: 1 }];
    assert.deepEqual(await checkProved({ setup: [INSTALL], commands: [unit, READS] }), {
      ...{ kind: "passed", old },
    });
    assert.equal(started.length, 7, "the command after it ran, once, with the fix");
    const waiting = await checkProved({ commands: [unit], knownFailures: "wait" });
    assert.deepEqual(waiting, { kind: "held", why: "wait", old });
    assert.deepEqual(await checkProved({ commands: [unit] }, "other"), {
      ...{ kind: "held", why: "unproven", old },
    });
    assert.deepEqual(await check({ commands: [unit] }), { kind: "held", why: "unproven", old });
  });

  it("names a test that failed once with the fix and never without it", async () => {
    const at = JSON.stringify(path.join(root().dir, "shaken"));
    const unit = suite(
      "unit",
      `t.red = false; t.counts = true; t.shaky = !fixed || fs.existsSync(${at}); if (fixed) fs.writeFileSync(${at}, "")`,
    );
    assert.deepEqual(await checkProved({ commands: [unit] }), {
      ...{ kind: "passed", old: [{ command: "unit", names: [OLD], count: 1 }] },
      unreliable: [{ command: "unit", names: ["test/a.test.ts > shaky"], count: 1 }],
    });
  });

  it("names the tests that failed when a command passes the second time", async () => {
    const at = JSON.stringify(path.join(root().dir, "slow"));
    const unit = suite(
      "unit",
      `t.counts = true; t.slow = fs.existsSync(${at}); fs.writeFileSync(${at}, "")`,
    );
    assert.deepEqual(await check({ commands: [unit] }), {
      ...{ kind: "passed", unstable: ["unit"] },
      unstableTests: [{ command: "unit", names: ["test/a.test.ts > slow"], count: 1 }],
    });
  });

  it("blames the fix for a new failure behind an old one, and says which is not its own", async () => {
    const run = await checkProved({
      commands: [suite("unit", "t.red = false; t.counts = !fixed; console.log('two failed')")],
    });
    assert.deepEqual(run, {
      ...{ kind: "failed", name: "unit", output: "two failed\n" },
      notItsFault: { names: [OLD], count: 1 },
    });
    // Nothing loads with the fix.
    const broken = (before: string) =>
      suite("unit", `if (fixed) { ${before} process.exit(1); } t.red = false; t.counts = true`);
    const empty = 'fs.writeFileSync(process.argv[1], "<testsuite></testsuite>");';
    assert.deepEqual(await checkProved({ commands: [broken(empty)] }), {
      ...{ kind: "failed", name: "unit", output: "" },
    });
    // Without any report nobody knows why.
    assert.deepEqual(await checkProved({ commands: [broken("")] }), {
      ...{ kind: "undecided", name: "unit", obstacle: { name: "unit", why: "tests-unclear" } },
    });
  });

  it("still finds what a later command says about the fix", async () => {
    const unit = suite("unit", "t.red = false; t.counts = true");
    const lint = js("lint", `${UNFIXED} process.exit(1)`);
    assert.deepEqual(await checkProved({ commands: [unit, lint] }), {
      ...{ kind: "failed", name: "lint", output: "" },
      notItsFault: { names: [OLD], count: 1 },
    });
    const missing = { name: "missing", run: ["no-such-program-anywhere"], timeoutMs: 60_000 };
    assert.deepEqual(await checkProved({ commands: [unit, missing] }), {
      ...{ kind: "unknown", name: "missing", why: "not-started" },
    });
  });

  it("does not take a report for more than it says", async () => {
    const gone = suite("unit", "t.red = false; t.counts = true; if (!fixed) t.gone = true");
    assert.deepEqual(await checkProved({ commands: [gone] }), {
      ...{ kind: "undecided", name: "unit", obstacle: { name: "unit", why: "tests-missing" } },
    });
    // A link to a report elsewhere is not read.
    const elsewhere = path.join(root().dir, "elsewhere.xml");
    await writeFile(elsewhere, '<testsuite><testcase name="red"><failure/></testcase></testsuite>');
    const link = `require("fs").symlinkSync(${JSON.stringify(elsewhere)}, process.argv[1]); process.exit(1)`;
    const linked: CheckCommand = {
      ...js("unit", link),
      ...{ run: [process.execPath, "-e", link, "{report}"], report: "junit" },
    };
    const unclear = {
      ...{ kind: "undecided", name: "unit", obstacle: { name: "unit", why: "tests-unclear" } },
    };
    assert.deepEqual(await checkProved({ commands: [linked] }), unclear);
    // Something besides the tests fails with the fix, and only the exit code tells.
    const limit = suite(
      "unit",
      "t.red = false; t.counts = true; if (fixed) process.once('exit', () => { process.exitCode = 9; })",
    );
    assert.deepEqual(await checkProved({ commands: [limit] }), unclear);
  });

  it("is undecided when a command fails twice through other tests each time", async () => {
    const at = JSON.stringify(path.join(root().dir, "turn"));
    const turns = suite(
      "unit",
      `const again = fs.existsSync(${at}); fs.writeFileSync(${at}, ""); t.a = again; t.b = !again`,
    );
    assert.deepEqual(await checkProved({ commands: [turns] }), {
      ...{ kind: "undecided", name: "unit", obstacle: { name: "unit", why: "tests-unstable" } },
    });
  });
});

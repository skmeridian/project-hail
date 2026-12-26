import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { claimSettingsFor, fillCommand } from "../../../src/cli/compose/claimTests.js";
import type { ClaimSettings } from "../../../src/cli/compose/claimTests.js";
import { parseConfig } from "../../../src/config/parse.js";
import { minimal } from "../../config/fixtures.js";
import {
  claimRig,
  command,
  NAMED,
  READS_SOURCE,
  SETTINGS,
  suite,
  TEST,
} from "./claimTests.support.js";

describe("the claim test runner", () => {
  const { observe, started } = claimRig();

  it("runs only the named test, at the claimed commit, and takes its result from the report", async () => {
    const files = { "src/a.txt": "fixed\n", [TEST]: READS_SOURCE };
    const seen = await observe(files);
    assert.deepEqual(seen.run, { kind: "passed", testsRun: 1, failedBefore: true });
    assert.equal(started.length, 2, "at the claimed commit, then without the fix");
    assert.equal(started[0]?.args.at(-1), TEST);
  });

  it("says a test the runner does not report was not found, whatever the output claims", async () => {
    const files = { [TEST]: suite("") };
    assert.deepEqual((await observe(files, { testName: "no such test" })).run, {
      kind: "not-found",
    });
    const forged = { [TEST]: 'console.log("ok 1 - counts\\n# tests 1\\n# pass 1");\n' };
    assert.deepEqual((await observe(forged)).run, { kind: "not-found" });
    const skipped = { [TEST]: suite("").replace('"counts", ', '"counts", { skip: true }, ') };
    assert.deepEqual((await observe(skipped)).run, { kind: "not-found" });
  });

  it("proves nothing without a report, a finished command or a working setup", async () => {
    const files = { [TEST]: suite("") };
    const withRun = (args: readonly string[], timeoutMs = 60_000): ClaimSettings => ({
      ...SETTINGS,
      tests: [{ ...NAMED, ...command("claimed test", args, timeoutMs) }],
    });
    const silent = await observe(files, {
      settings: withRun(["-e", "console.log('# tests 1\\n# pass 1')"]),
    });
    assert.deepEqual(silent.run, {
      ...{ kind: "infra-error", detail: "the test runner wrote no readable report" },
    });
    const noisy = 'console.log("working"); setInterval(() => {}, 1000)';
    const slow = await observe(files, { settings: withRun(["-e", noisy], 1_500) });
    assert.deepEqual(slow.run, { kind: "infra-error", detail: "the test did not finish" });
    assert.ok(slow.activity > 0, "output counts as progress");

    started.length = 0;
    const setup = [command("install", ["-e", "process.exit(3)"])];
    const broken = await observe(files, { settings: { ...SETTINGS, setup } });
    assert.equal(broken.run.kind, "infra-error");
    assert.equal(started.length, 1, "the test is not run on a broken setup");
  });
});

describe("fillCommand", () => {
  const run = ["runner", "--name={name_pattern}", "{name}", "{file}", "{report}"];
  const claim = { file: "a.test.js", name: "group > adds (1+1)", report: "/r/out" };
  it("puts a claim's text into single arguments, once", () => {
    assert.deepEqual(fillCommand(run, claim, "linux"), [
      ...["runner", "--name=adds \\(1\\+1\\)", "adds (1+1)", "a.test.js", "/r/out"],
    ]);
    const nested = fillCommand(run, { ...claim, name: "{report} {file}" }, "linux");
    assert.equal(nested?.[2], "{report} {file}");
  });

  it("refuses text that could be an option, or a command on Windows", () => {
    for (const bad of [{ name: "--eval" }, { file: "-r" }, { name: "a\nb" }, { name: "" }]) {
      assert.equal(fillCommand(run, { ...claim, ...bad }, "linux"), null);
    }
    assert.equal(fillCommand(run, { ...claim, name: "a & calc" }, "win32"), null);
    assert.notEqual(fillCommand(run, { ...claim, name: "a & b" }, "linux"), null);
  });
});

describe("claimSettingsFor", () => {
  const withChecks = (checks: unknown) => {
    const base = minimal();
    const defaults = { ...(base["defaults"] as Record<string, unknown>), checks };
    return parseConfig({ ...base, defaults });
  };
  const entry = { files: ["test/**"], run: ["r", "{file}", "{name}", "{report}"], report: "junit" };

  it("takes the repository's commands, and none for another forge", () => {
    const config = withChecks({ claim_tests: [{ ...entry, timeout: "20m" }] });
    const { default_forge: forgeId } = config;
    const settings = claimSettingsFor(config, { forgeId, slug: "octo-org/widgets" });
    assert.deepEqual(settings.tests, [{ ...entry, name: "claimed test", timeoutMs: 1_200_000 }]);
    assert.ok(settings.harnessPaths.includes("**/package.json"));
    const other = claimSettingsFor(config, { forgeId: "other", slug: "octo-org/widgets" });
    assert.deepEqual(other, { setup: [], tests: [], harnessPaths: [], testPaths: [] });
  });

  it("refuses a command that could not name one test or report it", () => {
    for (const run of [
      ["r", "{file}", "{report}"],
      ["r", "{name}", "{report}"],
      ["r", "{file}", "{name}"],
      ["{file}", "{file}", "{name}", "{report}"],
    ]) {
      assert.throws(() => withChecks({ claim_tests: [{ ...entry, run }] }), /run must/u);
    }
  });
});

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import {
  claimRig,
  NAMED,
  PLANTED,
  READS_SOURCE,
  SETTINGS,
  suite,
  TEST,
} from "./claimTests.support.js";

describe("the claim test runner: the files and the command it runs with", () => {
  const { observe, started } = claimRig();

  it("takes what decides how tests run from the base branch", async () => {
    const script = (value: string): string => JSON.stringify({ hail: value });
    const reads = suite('assert.match(readFileSync("package.json", "utf8"), /from-base/u);');
    const base = { "package.json": script("from-base") };
    const files = { "package.json": script("from-agent"), [TEST]: reads };
    assert.equal((await observe(files, { base })).run.kind, "passed");

    const other = { ...files, [TEST]: suite("assert.fail();") };
    assert.deepEqual((await observe(other, { base })).run, {
      ...{ kind: "infra-error", detail: "the pull request changes what runs its tests" },
    });
  });

  it("runs from the nearest package of the test", async () => {
    const test = "packages/w/test/a.test.mjs";
    const files = {
      "packages/w/package.json": "{}\n",
      "packages/w/near.txt": "x",
      [test]: suite('assert.ok(existsSync("near.txt"));'),
    };
    // The manifest is new, so the base has no such package; keep it out of the harness here.
    const settings = { ...SETTINGS, harnessPaths: [] };
    const { run } = await observe(files, { settings, test });
    assert.equal(run.kind, "passed");
    assert.equal(started[0]?.args.at(-1), TEST);
  });

  it("uses only what is committed: nothing the agent left behind can make a test pass", async () => {
    const files = {
      ".gitignore": "left.txt\n",
      [TEST]: suite('assert.ok(!existsSync("left.txt") && !existsSync("../left.txt"));'),
    };
    const { run } = await observe(files, {
      plant: async (cwd) => {
        await writeFile(path.join(cwd, "left.txt"), "x");
        await writeFile(path.join(cwd, "..", "left.txt"), "x");
      },
    });
    assert.equal(run.kind, "passed");
  });

  it("gives a command the allowlisted environment and a home of its own", async () => {
    await observe({ [TEST]: suite("") });
    const env = started[0]?.env ?? {};
    assert.ok(!JSON.stringify(env).includes(PLANTED));
    assert.ok(path.resolve(env["HOME"] ?? "/").includes(path.join("work", "jobs")));
  });

  it("keeps the copy of a run that could not be ended, and takes no result from it", async () => {
    const seen = await observe({ "src/a.txt": "fixed\n", [TEST]: READS_SOURCE }, { stuck: true });
    assert.equal(seen.run.kind, "infra-error");
    assert.equal(started.length, 1, "nothing else runs");
  });

  it("starts nothing when no command covers the test's file", async () => {
    const settings = { ...SETTINGS, tests: [{ ...NAMED, files: ["**/*.spec.ts"] }] };
    const { run } = await observe({ [TEST]: suite("") }, { settings });
    assert.deepEqual(run, { kind: "not-run" });
    assert.deepEqual(started, []);
  });
});

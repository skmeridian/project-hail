import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { composeCheckouts } from "../../../src/cli/compose/checkouts.js";
import type { ClaimSettings } from "../../../src/cli/compose/claimTests.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { FailedTest, LoneRuns } from "../../../src/pipeline/handlers/loneRun.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import type { SpawnSpec } from "../../../src/runners/types.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";
import {
  makeOrigin,
  makeTempRoot,
  systemClock,
  TEST_IDENTITY,
} from "../../workspace/support/harness.js";
import { TEST_POLICY } from "../../workspace/support/rig.js";

const PLANTED = "planted-value-nobody-may-see";
const FILE = "test/a.test.mjs";
const COUNTS: FailedTest = { file: FILE, name: "counts" };
const SETTINGS: ClaimSettings = {
  setup: [],
  tests: [
    {
      ...{ name: "claimed test", timeoutMs: 60_000, files: ["**/*.test.mjs"], report: "junit" },
      run: [
        ...[process.execPath, "--test", "--test-reporter=junit"],
        ...["--test-reporter-destination={report}", "--test-name-pattern={name_pattern}", "{file}"],
      ],
    },
  ],
  harnessPaths: ["**/package.json"],
  testPaths: ["test/**"],
};
/** A test file with the test "counts" and another one that always fails. */
const suite = (body: string): string =>
  'import assert from "node:assert/strict";\nimport { existsSync } from "node:fs";\n' +
  `import { test } from "node:test";\ntest("counts", () => {\n${body}\n});\n` +
  'test("another", () => { assert.fail("not the named one"); });\n';
/** Passes on the base and at the head alone, and fails when both are together. */
const NEEDS_BOTH = suite(
  'assert.ok(!(existsSync("src/base.txt") && existsSync("src/topic.txt")));',
);
const TOPIC = { "src/topic.txt": "x\n" };

describe("the run of a failed test with one pull request alone", () => {
  let root: TempRoot;
  let origin: Origin;
  let roots: { readonly workRoot: string; readonly hostRoot: string };
  let branchNo = 0;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    roots = { workRoot: path.join(root.dir, "work"), hostRoot: path.join(root.dir, "host") };
    await mkdir(roots.workRoot);
    await mkdir(roots.hostRoot);
  });
  after(async () => {
    await root.dispose();
  });

  /** Everything the remote holds: its refs and every object in it. */
  const remote = async (): Promise<string> => {
    const at = { cwd: root.dir, gitDir: origin.url };
    const refs = await root.git.text(["for-each-ref"], at);
    return `${refs}\n${await root.git.text(["cat-file", "--batch-all-objects", "--batch-check"], at)}`;
  };

  /** Runs `tests` for a pull request with `head` on a base that got `moved` after it was opened. */
  const run = async (input: {
    readonly base?: Record<string, string>;
    readonly head: Record<string, string>;
    readonly moved?: Record<string, string>;
    readonly tests?: readonly FailedTest[];
    readonly settings?: ClaimSettings;
  }): Promise<LoneRuns & { readonly baseTip: string; readonly started: readonly SpawnSpec[] }> => {
    const host = new FakeCodeHost();
    host.addRepo("octo-org/widgets");
    Object.assign(host.repo, { cloneUrl: () => origin.url });
    const guarded = guardWrites(host, () => "live", { log: new MemoryLogger() });
    const started: SpawnSpec[] = [];
    const real = createNodeProcessHost();
    const tracker = new MemoryResourceTracker();
    const { loneRuns } = await composeCheckouts({
      ...{ ...roots, forges: { get: () => guarded }, tracker, clock: systemClock },
      artifacts: { save: () => Promise.reject(new Error("no work is preserved here")) },
      shadowCommits: {
        save: () => Promise.reject(new Error("no commit is stored here")),
        read: () => Promise.reject(new Error("no stored commit is read here")),
      },
      ...{ log: new MemoryLogger(), hostname: "host-a", identity: TEST_IDENTITY },
      hostEnv: { ...process.env, HAIL_APP_KEY: PLANTED, GH_TOKEN: PLANTED },
      pushPolicyFor: () => TEST_POLICY,
      lockfilesFor: () => [],
      sizeExclusionsFor: () => ({ lockfiles: [], excludedPaths: [] }),
      scanBuildPush: () => ({ push: true }),
      maxPatchBytes: 100_000,
      claimTests: {
        processHost: {
          spawn: (spec) => {
            started.push(spec);
            return real.spawn(spec);
          },
          killTree: (pid) => real.killTree(pid),
          isAlive: (pid) => real.isAlive(pid),
        },
        ...{ tracker, platform: process.platform },
        settingsFor: () => input.settings ?? SETTINGS,
      },
    });
    assert.ok(loneRuns !== null);
    const branch = `topic-${String((branchNo += 1))}`;
    const baseBranch = `${branch}-base`;
    await origin.branch(baseBranch, "main");
    const first = await origin.commit(
      baseBranch,
      { "package.json": "{}\n", ...input.base },
      "base",
    );
    await origin.branch(branch, first);
    const headSha = await origin.commit(branch, input.head, "work");
    const baseTip =
      input.moved === undefined ? first : await origin.commit(baseBranch, input.moved, "later");
    const before = await remote();
    const answer = await loneRuns.run({
      pull: host.addPr({ slug: "octo-org/widgets", headBranch: branch, baseBranch, headSha }),
      ...{ headSha, threadKey: "octo-org/widgets#7", jobId: "job-1" },
      signal: new AbortController().signal,
      tests: input.tests ?? [COUNTS],
    });
    // Whatever the answer: nothing left the machine, and nothing stays on it.
    assert.equal(await remote(), before, "the remote is as it was");
    const asked = host.calls.map(({ op }) => op).filter((op) => op.endsWith("Credentials"));
    assert.deepEqual([...new Set(asked)], ["identity.gitCredentials"], "none to push with");
    assert.deepEqual(await readdir(path.join(roots.workRoot, "jobs")), []);
    assert.deepEqual(tracker.active(), []);
    assert.equal(answer.baseSha, baseTip);
    return { ...answer, baseTip, started };
  };

  it("finds a failure that shows only with the current base merged in", async () => {
    const base = { [FILE]: NEEDS_BOTH };
    const seen = await run({ base, head: TOPIC, moved: { "src/base.txt": "x\n" } });
    assert.deepEqual(seen.result, { kind: "failed" });
    assert.deepEqual(seen.test, COUNTS);
    assert.equal(seen.started.length, 3, "twice at the merged commit, then on the base");
    assert.ok(!JSON.stringify(seen.started.map(({ env }) => env)).includes(PLANTED));
    // The base has not moved: the head itself is what the queue would test.
    assert.deepEqual((await run({ base, head: TOPIC })).result, { kind: "passed" });
  });

  it("does not take a failure of the base for the pull request's", async () => {
    const seen = await run({ head: TOPIC, moved: { [FILE]: suite("assert.fail();") } });
    assert.deepEqual(seen.result, { kind: "fails-on-base" });
  });

  it("blames nobody for a test that fails once and passes once", async () => {
    const mark = JSON.stringify(path.join(root.dir, "ran-before"));
    const unreliable = suite(
      `const ran = existsSync(${mark}); writeFileSync(${mark}, ""); assert.ok(ran);`,
    ).replace("{ existsSync }", "{ existsSync, writeFileSync }");
    const seen = await run({ base: { [FILE]: unreliable }, head: TOPIC });
    assert.deepEqual(seen.result, { kind: "unknown", gap: "unreliable" });
    assert.deepEqual(seen.test, COUNTS);
    assert.equal(seen.started.length, 2, "a pass on the base would say nothing");
  });

  it("takes a failing test the pull request brought for its own", async () => {
    const own = { [FILE]: suite("assert.fail();") };
    assert.deepEqual((await run({ head: own })).result, { kind: "failed" });
    // The file is on the base, without this test.
    const other = suite("").replace('test("counts"', 'test("something else"');
    assert.deepEqual((await run({ base: { [FILE]: other }, head: own })).result, {
      kind: "failed",
    });
  });

  it("judges a file that did not load by whether it loads, not by its tests", async () => {
    const tests = [{ file: FILE }];
    const lib = "export const added = () => 1;\n";
    const uses = `import { added } from "../src/lib.mjs";\n${suite("added();")}`;
    const base = { "src/lib.mjs": lib, [FILE]: uses };
    const broken = { "src/lib.mjs": "export const renamed = () => 1;\n" };
    assert.deepEqual((await run({ base, head: broken, tests })).result, { kind: "failed" });
    assert.deepEqual((await run({ base, head: TOPIC, tests })).result, { kind: "passed" });
  });

  it("says why it does not know, and never calls that a pass", async () => {
    const gapOf = async (input: Parameters<typeof run>[0]): Promise<string> => {
      const { result, started } = await run(input);
      assert.ok(result.kind === "unknown", result.kind);
      return `${result.gap}, ${String(started.length)} started`;
    };
    const good = { [FILE]: suite("") };
    assert.equal(
      await gapOf({ head: { "src/a.txt": "one\n" }, moved: { "src/a.txt": "two\n" } }),
      "conflict, 0 started",
    );
    const none = { ...SETTINGS, tests: [] };
    assert.equal(await gapOf({ head: good, settings: none }), "no-command, 0 started");
    for (const file of ["test/no.test.mjs", "../a.test.mjs", "/etc/a.test.mjs"]) {
      const tests = [{ file, name: "counts" }];
      assert.equal(await gapOf({ head: good, tests }), "not-found, 0 started");
    }
    const missing = [{ file: FILE, name: "no such test" }];
    assert.equal(await gapOf({ head: good, tests: missing }), "not-found, 1 started");
    const harness = { ...good, "package.json": '{ "type": "module" }\n' };
    assert.equal(await gapOf({ head: harness }), "harness-changed, 1 started");
    const exit = { name: "install", run: [process.execPath, "-e", "process.exit(3)"] };
    const setup = [{ ...exit, timeoutMs: 60_000 }];
    assert.equal(
      await gapOf({ head: good, settings: { ...SETTINGS, setup } }),
      "not-finished, 1 started",
    );
  });

  it("goes on past a test that passes, and stops at the first one that is its own", async () => {
    const other = "test/b.test.mjs";
    const head = { [FILE]: suite("assert.fail();"), [other]: suite("") };
    const tests = [{ file: other, name: "counts" }, COUNTS, { file: other, name: "another" }];
    const seen = await run({ head, tests });
    assert.deepEqual(seen.test, COUNTS);
    // The first one passed; the second failed twice and is not on the base, so nothing runs there.
    assert.equal(seen.started.length, 3);
  });
});

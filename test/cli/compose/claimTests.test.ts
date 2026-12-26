import assert from "node:assert/strict";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { composeCheckouts } from "../../../src/cli/compose/checkouts.js";
import { claimSettingsFor, fillCommand } from "../../../src/cli/compose/claimTests.js";
import type { ClaimSettings, ClaimTestCommand } from "../../../src/cli/compose/claimTests.js";
import type { HostCommand } from "../../../src/cli/compose/hostCommands.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { FixClaimObservation } from "../../../src/pipeline/protocol/claims.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import type { ProcessHost, SpawnSpec } from "../../../src/runners/types.js";
import { minimal } from "../../config/fixtures.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { neverGone } from "../../fakes/processHost.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";
import {
  commitFiles,
  makeOrigin,
  makeTempRoot,
  systemClock,
  TEST_IDENTITY,
} from "../../workspace/support/harness.js";
import { TEST_POLICY } from "../../workspace/support/rig.js";

const PLANTED = "planted-value-nobody-may-see";
const command = (name: string, args: readonly string[], timeoutMs = 60_000): HostCommand => ({
  ...{ name, run: [process.execPath, ...args], timeoutMs },
});
const TEST = "test/a.test.mjs";
const NAMED: ClaimTestCommand = {
  ...command("claimed test", [
    ...["--test", "--test-reporter=junit", "--test-reporter-destination={report}"],
    ...["--test-name-pattern={name_pattern}", "{file}"],
  ]),
  ...{ files: ["**/*.test.mjs"], report: "junit" },
};
const SETTINGS: ClaimSettings = {
  setup: [],
  tests: [NAMED],
  harnessPaths: ["**/package.json"],
  testPaths: ["test/**"],
};
/** A test file with the test "counts" and another one that always fails. */
const suite = (body: string): string =>
  'import assert from "node:assert/strict";\nimport { existsSync, readFileSync } from "node:fs";\n' +
  `import { test } from "node:test";\ntest("counts", () => {\n${body}\n});\n` +
  'test("another", () => { assert.fail("not the named one"); });\n';
const READS_SOURCE = suite('assert.equal(readFileSync("src/a.txt", "utf8"), "fixed\\n");');

describe("the claim test runner", () => {
  let root: TempRoot;
  let origin: Origin;
  let roots: { readonly workRoot: string; readonly hostRoot: string };
  let started: SpawnSpec[];
  let branchNo = 0;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    roots = { workRoot: path.join(root.dir, "work"), hostRoot: path.join(root.dir, "host") };
    await mkdir(roots.workRoot);
    await mkdir(roots.hostRoot);
  });
  beforeEach(() => {
    started = [];
  });
  after(async () => {
    await root.dispose();
  });

  /** Commits `files` as an agent would, pushes them, and observes claims on that commit. */
  const observe = async (
    files: Record<string, string>,
    options: {
      readonly settings?: ClaimSettings;
      readonly test?: string;
      readonly testName?: string;
      /** What the base branch holds beyond the first commit. */
      readonly base?: Record<string, string>;
      /** Claims the commit the pull request started from instead of the agent's. */
      readonly claimBase?: boolean;
      readonly plant?: (cwd: string) => Promise<void>;
      /** No process can be ended: the one copy the claim ran in stays. */
      readonly stuck?: boolean;
    } = {},
  ): Promise<FixClaimObservation & { readonly activity: number }> => {
    const host = new FakeCodeHost();
    host.addRepo("octo-org/widgets");
    Object.assign(host.repo, { cloneUrl: () => origin.url });
    const guarded = guardWrites(host, () => "live", { log: new MemoryLogger() });
    const real = createNodeProcessHost();
    const spy: ProcessHost = {
      spawn: (spec) => {
        started.push(spec);
        return real.spawn(spec);
      },
      killTree: (pid) => real.killTree(pid),
      isAlive: (pid) => real.isAlive(pid),
    };
    const processHost = options.stuck === true ? neverGone(spy) : spy;
    const tracker = new MemoryResourceTracker();
    const ports = await composeCheckouts({
      ...{ ...roots, forges: { get: () => guarded }, tracker, clock: systemClock },
      artifacts: { save: () => Promise.reject(new Error("no work is preserved here")) },
      shadowCommits: {
        save: () => Promise.reject(new Error("no commit is stored here")),
        read: () => Promise.resolve(null),
      },
      ...{ log: new MemoryLogger(), hostname: "host-a", identity: TEST_IDENTITY },
      hostEnv: { ...process.env, HAIL_APP_KEY: PLANTED, GH_TOKEN: PLANTED, WIDGET: PLANTED },
      sizeExclusionsFor: () => ({ lockfiles: [], excludedPaths: [] }),
      pushPolicyFor: () => TEST_POLICY,
      maxPatchBytes: 100_000,
      claimTests: {
        processHost,
        tracker,
        platform: process.platform,
        settingsFor: () => options.settings ?? SETTINGS,
      },
    });
    const branch = `topic-${String((branchNo += 1))}`;
    const baseBranch = `${branch}-base`;
    await origin.branch(baseBranch, "main");
    const baseFiles = { "package.json": "{}\n", ...options.base };
    const baseSha = await origin.commit(baseBranch, baseFiles, "base");
    await origin.branch(branch, baseBranch);
    const headSha = await origin.commit(branch, { "src/a.txt": `${branch}\n` }, "work");
    let activity = 0;
    const checkout = await ports.fixCheckouts.acquire({
      pull: host.addPr({ slug: "octo-org/widgets", headBranch: branch, baseBranch, headSha }),
      ...{ headSha, threadKey: "octo-org/widgets#7", jobId: "job-1" },
      ...{ profile: "workspace-write", signal: new AbortController().signal },
      onActivity: () => {
        activity += 1;
      },
    });
    try {
      const sha = await commitFiles(root.git, checkout.cwd, files, "agent commit");
      await options.plant?.(checkout.cwd);
      assert.equal((await checkout.push("dry-run", await checkout.head())).kind, "would-push");
      const seen = await checkout.observeClaim({
        sha: options.claimBase === true ? baseSha : sha,
        ...{ test: options.test ?? TEST, testName: options.testName ?? "counts" },
      });
      return { ...seen, activity };
    } finally {
      await checkout.release();
      const jobs = path.join(roots.workRoot, "jobs");
      const kept = await readdir(jobs);
      const kinds = tracker.active().map(({ kind }) => kind);
      assert.equal(kept.length, options.stuck === true ? 1 : 0);
      assert.deepEqual(kinds, options.stuck === true ? ["workspace", "process"] : []);
      for (const name of kept) await rm(path.join(jobs, name), { recursive: true });
    }
  };

  it("runs only the named test, at the claimed commit, and takes its result from the report", async () => {
    const files = { "src/a.txt": "fixed\n", [TEST]: READS_SOURCE };
    const seen = await observe(files);
    assert.deepEqual(seen.run, { kind: "passed", testsRun: 1, failedBefore: true });
    assert.equal(started.length, 2, "at the claimed commit, then without the fix");
    assert.equal(started[0]?.args.at(-1), TEST);
  });

  it("refutes a claim whose test fails at the commit and not on the base", async () => {
    const base = { "src/a.txt": "fixed\n", [TEST]: READS_SOURCE };
    const { run } = await observe({ "src/a.txt": "broken\n" }, { base });
    assert.deepEqual(run, { kind: "failed", testsRun: 1 });
    assert.equal(started.length, 2, "the base was asked as well");
  });

  /** The kind of a passing run and what it says about the time before the fix. */
  const beforeOf = async (
    files: Record<string, string>,
    base: Record<string, string> = {},
  ): Promise<boolean | null | string> => {
    const { run } = await observe(files, { base });
    return run.kind === "passed" ? run.failedBefore : run.kind;
  };
  const reads = (text: string): string =>
    suite(`assert.match(readFileSync("src/a.txt", "utf8"), /${text}/u);`);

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

  it("does not accept a commit the base already has", async () => {
    const base = { [TEST]: suite("") };
    const seen = await observe({ "src/b.txt": "x\n" }, { base, claimBase: true });
    assert.equal(seen.shaOnBranch, false);
    assert.deepEqual(started, []);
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

    started = [];
    const setup = [command("install", ["-e", "process.exit(3)"])];
    const broken = await observe(files, { settings: { ...SETTINGS, setup } });
    assert.equal(broken.run.kind, "infra-error");
    assert.equal(started.length, 1, "the test is not run on a broken setup");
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

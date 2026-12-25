import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { composeCheckouts } from "../../../src/cli/compose/checkouts.js";
import { claimCommandsFor, judgeRun } from "../../../src/cli/compose/claimTests.js";
import type { ClaimCommands, HostCommand } from "../../../src/cli/compose/claimTests.js";
import { createTestCounter } from "../../../src/cli/compose/testCount.js";
import { parseConfig } from "../../../src/config/parse.js";
import type { FixClaimObservation } from "../../../src/pipeline/protocol/claims.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import type { ProcessHost, SpawnSpec } from "../../../src/runners/types.js";
import { minimal } from "../../config/fixtures.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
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
const SUITE = command("test", ["--test", "--test-reporter=tap", "test/a.test.mjs"]);
/** A test file; `body` runs inside its only test. */
const suite = (body: string): string =>
  'import assert from "node:assert/strict";\nimport { existsSync } from "node:fs";\n' +
  `import { test } from "node:test";\ntest("a", () => {\n${body}\n});\n`;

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
    commands: ClaimCommands,
    files: Record<string, string>,
    options: { readonly claims?: number; readonly plant?: (cwd: string) => Promise<void> } = {},
  ): Promise<{ readonly run: FixClaimObservation["run"]; readonly activity: number }> => {
    const host = new FakeCodeHost();
    host.addRepo("octo-org/widgets");
    Object.assign(host.repo, { cloneUrl: () => origin.url });
    const guarded = guardWrites(host, () => "live", { log: new MemoryLogger() });
    const real = createNodeProcessHost();
    const processHost: ProcessHost = {
      spawn: (spec) => {
        started.push(spec);
        return real.spawn(spec);
      },
      killTree: (pid) => real.killTree(pid),
      isAlive: (pid) => real.isAlive(pid),
    };
    const tracker = new MemoryResourceTracker();
    const ports = await composeCheckouts({
      ...{ ...roots, forges: { get: () => guarded }, tracker, clock: systemClock },
      artifacts: { save: () => Promise.reject(new Error("no work is preserved here")) },
      ...{ log: new MemoryLogger(), hostname: "host-a", identity: TEST_IDENTITY },
      hostEnv: { ...process.env, HAIL_APP_KEY: PLANTED, GH_TOKEN: PLANTED, WIDGET: PLANTED },
      pushPolicyFor: () => TEST_POLICY,
      maxPatchBytes: 100_000,
      claimTests: { processHost, tracker, commandsFor: () => commands },
    });
    const branch = `topic-${String((branchNo += 1))}`;
    await origin.branch(branch, "main");
    const headSha = await origin.commit(branch, { "src/a.txt": `${branch}\n` }, "work");
    let activity = 0;
    const checkout = await ports.fixCheckouts.acquire({
      pull: host.addPr({ slug: "octo-org/widgets", headBranch: branch, headSha }),
      ...{ headSha, threadKey: "octo-org/widgets#7", jobId: "job-1" },
      ...{ profile: "workspace-write", signal: new AbortController().signal },
      onActivity: () => {
        activity += 1;
      },
    });
    try {
      const sha = await commitFiles(root.git, checkout.cwd, files, "agent commit");
      await options.plant?.(checkout.cwd);
      assert.equal((await checkout.push("dry-run")).kind, "would-push");
      let run: FixClaimObservation["run"] = { kind: "not-run" };
      for (let n = 0; n < (options.claims ?? 1); n += 1) {
        ({ run } = await checkout.observeClaim({ sha, test: "test/a.test.mjs" }));
      }
      return { run, activity };
    } finally {
      await checkout.release();
      assert.deepEqual(await readdir(path.join(roots.workRoot, "jobs")), []);
      assert.deepEqual(tracker.active(), []);
    }
  };

  it("runs the configured suite at the claimed commit, once, and counts its tests", async () => {
    const files = { "test/a.test.mjs": suite("assert.ok(true);") };
    const { run, activity } = await observe({ setup: [], commands: [SUITE] }, files, { claims: 2 });
    assert.deepEqual(run, { kind: "passed", testsRun: 1 });
    assert.equal(started.length, 1, "two claims on one commit share a run");
    assert.deepEqual(started[0]?.args, SUITE.run.slice(1), "nothing of the claim is an argument");
    assert.ok(activity > 0);
  });

  it("reports a failing suite as failed", async () => {
    const files = { "test/a.test.mjs": suite("assert.ok(false);") };
    const { run } = await observe({ setup: [], commands: [SUITE] }, files);
    assert.deepEqual(run, { kind: "failed", testsRun: 1 });
  });

  it("uses only what is committed: nothing the agent left behind can make a test pass", async () => {
    const files = {
      ".gitignore": "left.txt\n",
      "test/a.test.mjs": suite('assert.ok(!existsSync("left.txt") && !existsSync("../left.txt"));'),
    };
    const { run } = await observe({ setup: [], commands: [SUITE] }, files, {
      plant: async (cwd) => {
        await writeFile(path.join(cwd, "left.txt"), "x");
        await writeFile(path.join(cwd, "..", "left.txt"), "x");
      },
    });
    assert.deepEqual(run, { kind: "passed", testsRun: 1 });
  });

  it("gives a command the allowlisted environment and a home of its own", async () => {
    await observe({ setup: [], commands: [SUITE] }, { "test/a.test.mjs": suite("") });
    const env = started[0]?.env ?? {};
    assert.ok(!JSON.stringify(env).includes(PLANTED));
    assert.ok(path.resolve(env["HOME"] ?? "/").includes(path.join("work", "jobs")));
  });

  it("proves nothing without a test summary, a finished command or a working setup", async () => {
    const files = { "test/a.test.mjs": suite("") };
    const silent = await observe({ setup: [], commands: [command("lint", ["-e", "0"])] }, files);
    assert.equal(silent.run.kind, "infra-error");

    const hang = command("hang", ["-e", "setInterval(() => {}, 1000)"], 1_500);
    const slow = await observe({ setup: [], commands: [hang, SUITE] }, files);
    assert.deepEqual(slow.run, { kind: "infra-error", detail: '"hang" did not finish' });

    started = [];
    const broken = command("install", ["-e", "process.exit(3)"]);
    const setup = await observe({ setup: [broken], commands: [SUITE] }, files);
    assert.equal(setup.run.kind, "infra-error");
    assert.equal(started.length, 1, "the checks are not run on a broken setup");
  });

  it("starts nothing when the operator configured no command", async () => {
    const files = { "test/a.test.mjs": suite("") };
    const { run } = await observe({ setup: [SUITE], commands: [] }, files);
    assert.deepEqual(run, { kind: "not-run" });
    assert.deepEqual(started, []);
  });
});

describe("claimCommandsFor", () => {
  it("takes the commands of the repository's configuration, and none for another forge", () => {
    const base = minimal();
    const checks = { commands: [{ name: "test", run: ["pnpm", "test"], timeout: "20m" }] };
    const defaults = { ...(base["defaults"] as Record<string, unknown>), checks };
    const config = parseConfig({ ...base, defaults });
    const { default_forge: forgeId } = config;
    assert.deepEqual(claimCommandsFor(config, { forgeId, slug: "octo-org/widgets" }), {
      setup: [],
      commands: [{ name: "test", run: ["pnpm", "test"], timeoutMs: 1_200_000 }],
    });
    const other = claimCommandsFor(config, { forgeId: "other", slug: "octo-org/widgets" });
    assert.deepEqual(other, { setup: [], commands: [] });
  });
});

describe("judgeRun", () => {
  const end = (exitCode: number | null, tests: number | null) => ({ name: "x", exitCode, tests });
  it("needs a finished run and a recognised summary", () => {
    assert.equal(judgeRun([end(0, 3), end(null, null)]).kind, "infra-error");
    assert.equal(judgeRun([end(0, null)]).kind, "infra-error");
    assert.equal(judgeRun([end(1, null)]).kind, "infra-error");
    assert.deepEqual(judgeRun([end(0, null), end(0, 3)]), { kind: "passed", testsRun: 3 });
    assert.deepEqual(judgeRun([end(1, null), end(0, 3)]), { kind: "failed", testsRun: 3 });
    assert.deepEqual(judgeRun([end(0, 0)]), { kind: "passed", testsRun: 0 });
  });
});

describe("createTestCounter", () => {
  const count = (text: string): number | null => {
    const counter = createTestCounter();
    text.split("\n").forEach((line) => {
      counter.add(line);
    });
    return counter.total();
  };
  for (const [runner, text, expected] of [
    ["node:test, tap", "# tests 5\n# pass 3\n# fail 1\n# skipped 1", 4],
    ["node:test, spec", "ℹ tests 2\nℹ pass 2\nℹ fail 0", 2],
    ["jest", "Tests:       1 failed, 1 skipped, 2 passed, 4 total", 3],
    ["vitest, coloured", "\u001b[2m      Tests \u001b[22m \u001b[32m12 passed\u001b[39m (12)", 12],
    ["pytest", "========= 1 failed, 2 passed, 1 skipped in 0.12s =========", 3],
    ["pytest, quiet", "2 passed in 0.12s", 2],
    [
      "cargo, two crates",
      "test result: ok. 3 passed; 0 failed; 1 ignored\ntest result: ok. 1 passed; 0 failed; 0 ignored",
      4,
    ],
    ["mocha", "  3 passing (10ms)\r\n  1 failing", 4],
    ["go -v", "--- PASS: TestA (0.00s)\n    --- FAIL: TestA/b (0.00s)", 2],
    ["a filter that matches nothing", "# tests 0\n# pass 0\n# fail 0", 0],
    ["no summary", "all good\n12 files passed over", null],
  ] as const) {
    it(`reads ${runner}`, () => {
      assert.equal(count(text), expected);
    });
  }
});

import assert from "node:assert/strict";
import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import { composeCheckouts } from "../../../src/cli/compose/checkouts.js";
import { fixChecksFor } from "../../../src/cli/compose/fixChecks.js";
import type { FixCheckSettings } from "../../../src/cli/compose/fixChecks.js";
import type { CheckCommand } from "../../../src/cli/compose/checkCopy.js";
import type { HostCommand } from "../../../src/cli/compose/hostCommands.js";
import { parseConfig } from "../../../src/config/parse.js";
import { CHECKOUT_OF } from "../../../src/core/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { CheckRun, ProvingTest } from "../../../src/pipeline/handlers/fixPorts.js";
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
/** A command that runs a line of JavaScript. */
const js = (name: string, code: string, timeoutMs = 60_000): HostCommand => ({
  ...{ name, run: [process.execPath, "-e", code], timeoutMs },
});
/** Passes only without the fix, so a failure is the fix's. */
const UNFIXED =
  'if (require("fs").readFileSync("src/a.txt", "utf8").startsWith("topic-")) process.exit(0);';
/** Fails unless `src/a.txt` holds the fix. */
const READS = js(
  "reads",
  'const t = require("fs").readFileSync("src/a.txt", "utf8"); console.log("saw " + t.trim()); if (t !== "fixed\\n" && !t.startsWith("topic-")) process.exit(3);',
);

describe("the checks before a push", () => {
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

  /**
   * Commits `files` as an agent would and runs the checks on them. Asserts
   * that nothing is left behind, or, with `stuck`, where no process can be
   * ended, exactly the copy the first command ran in.
   */
  const check = async (
    settings: Partial<FixCheckSettings>,
    files: Record<string, string> | null = { "src/a.txt": "fixed\n" },
    plant: (cwd: string) => Promise<void> = () => Promise.resolve(),
    signal = new AbortController().signal,
    stuck = false,
    proofs: readonly ProvingTest[] = [],
  ): Promise<CheckRun> => {
    const host = new FakeCodeHost();
    host.addRepo("octo-org/widgets");
    Object.assign(host.repo, { cloneUrl: () => origin.url });
    const guarded = guardWrites(host, () => "shadow", { log: new MemoryLogger() });
    const real = createNodeProcessHost();
    const spy: ProcessHost = {
      spawn: (spec) => {
        started.push(spec);
        return real.spawn(spec);
      },
      killTree: (pid) => real.killTree(pid),
      isAlive: (pid) => real.isAlive(pid),
    };
    const processHost = stuck ? neverGone(spy) : spy;
    const tracker = new MemoryResourceTracker();
    const ports = await composeCheckouts({
      ...{ ...roots, forges: { get: () => guarded }, tracker, clock: systemClock },
      artifacts: { save: () => Promise.reject(new Error("no work is preserved here")) },
      shadowCommits: {
        save: () => Promise.reject(new Error("no commit is stored here")),
        read: () => Promise.resolve(null),
      },
      ...{ log: new MemoryLogger(), hostname: "host-a", identity: TEST_IDENTITY },
      hostEnv: { ...process.env, HAIL_APP_KEY: PLANTED, GH_TOKEN: PLANTED },
      ...{
        sizeExclusionsFor: () => ({ lockfiles: [], excludedPaths: [] }),
        pushPolicyFor: () => TEST_POLICY,
        maxPatchBytes: 100_000,
      },
      fixChecks: {
        ...{ processHost, tracker, platform: process.platform },
        settingsFor: () => ({
          setup: [],
          commands: [],
          maxOutputChars: 1_000,
          recheckMs: 600_000,
          knownFailures: "push" as const,
          ...settings,
        }),
      },
    });
    const branch = `topic-${String((branchNo += 1))}`;
    await origin.branch(branch, "main");
    const headSha = await origin.commit(branch, { "src/a.txt": `${branch}\n` }, "work");
    const checkout = await ports.fixCheckouts.acquire({
      pull: host.addPr({ slug: "octo-org/widgets", headBranch: branch, headSha }),
      ...{ headSha, threadKey: "octo-org/widgets#7", jobId: "job-1" },
      ...{ profile: "workspace-write", signal },
    });
    try {
      if (files !== null) await commitFiles(root.git, checkout.cwd, files, "agent commit");
      await plant(checkout.cwd);
      const head = await checkout.head();
      const run = await checkout.runChecks(head, proofs, signal);
      assert.equal(await checkout.head(), head);
      return run;
    } finally {
      await checkout.release();
      const jobs = path.join(roots.workRoot, "jobs");
      const kept = (await readdir(jobs)).map((name) => path.join(jobs, name));
      const rows = tracker.active();
      const cwds = started.map(({ cwd }) => path.dirname(cwd));
      assert.deepEqual(kept, stuck ? cwds : []);
      // The janitor waits for the process, because both rows have one owner.
      const owner = { kind: "job", id: "job-1" };
      assert.deepEqual(
        rows.map((row) => [row.kind, row.owner]),
        stuck ? ["workspace", "process"].map((kind) => [kind, owner]) : [],
      );
      // The limit of left checkouts per pull request counts the copy.
      for (const row of rows.filter(({ kind }) => kind === "workspace")) {
        assert.equal(row.meta?.[CHECKOUT_OF], "octo-org/widgets#7");
        assert.ok(row.expiresAt !== undefined && row.expiresAt <= systemClock.now());
      }
      for (const dir of kept) await rm(dir, { recursive: true });
    }
  };

  it("passes when every command succeeds, after the setup, on the committed files only", async () => {
    const setup = [js("install", 'require("fs").writeFileSync("installed", "")')];
    const wants = js("wants", 'require("fs").statSync("installed")');
    assert.deepEqual(await check({ setup, commands: [READS, wants] }), { kind: "passed" });
    // What the agent only left in the tree, ignored or not, would not be pushed and does not count.
    const run = await check({ commands: [READS] }, { "src/a.txt": "broken\n" }, (cwd) =>
      writeFile(path.join(cwd, "src", "a.txt"), "fixed\n"),
    );
    assert.deepEqual(run, { kind: "failed", name: "reads", output: "saw broken\n" });
  });

  it("runs nothing on a commit with a link that leads out of its files", async () => {
    const commitLink = (target: string) => async (cwd: string) => {
      const at = { cwd, identity: TEST_IDENTITY };
      const id = await root.git.text(["hash-object", "-w", "--stdin"], { ...at, stdin: target });
      await root.git.run(["update-index", "--add", "--cacheinfo", `120000,${id},src/link`], at);
      await root.git.run(["commit", "--quiet", "-m", "a link"], at);
    };
    const fixed = { "src/a.txt": "fixed\n" };
    assert.deepEqual(await check({ commands: [READS] }, fixed, commitLink("../src/a.txt")), {
      kind: "passed",
    });
    started = [];
    for (const target of ["../../../host", root.dir]) {
      const setup = [js("install", "0")];
      const run = await check({ setup, commands: [READS] }, fixed, commitLink(target));
      assert.deepEqual(run, { kind: "unknown", name: "install", why: "link-leads-out" });
    }
    assert.deepEqual(started, []);
  });

  it("stops at the first command that fails and keeps the last whole lines of its output", async () => {
    const outputOf = async (code: string) => {
      const noisy = js(
        "noisy",
        `${UNFIXED} console.log("x".repeat(5000)); ${code} process.exitCode = 1;`,
      );
      const run = await check({ commands: [noisy, READS], maxOutputChars: 20 });
      return run.kind === "failed" && run.name === "noisy" ? run.output : run;
    };
    assert.equal(await outputOf('console.log("the end");'), "the end\n");
    assert.equal(await outputOf(""), "", "a line that does not fit is left out whole");
    assert.equal(started.length, 6, "each time twice with the fix and once without it");
  });

  /** A command whose first `times` runs fail, wherever they run: the count stands for load or a clock. */
  let counters = 0;
  const flaky = (name: string, times: number, rest = ""): HostCommand => {
    const at = JSON.stringify(path.join(root.dir, `count-${String((counters += 1))}`));
    return js(
      name,
      `const fs = require("fs"); const n = fs.existsSync(${at}) ? fs.readFileSync(${at}, "utf8").length : 0; fs.writeFileSync(${at}, "x".repeat(n + 1)); if (n < ${String(times)}) process.exit(1); ${rest}`,
    );
  };
  const INSTALL = js("install", 'require("fs").writeFileSync("installed", "")');

  it("goes on after a command that fails once and passes on the same commit, and names it", async () => {
    const run = await check({ setup: [INSTALL], commands: [flaky("once", 1), READS] });
    assert.deepEqual(run, { kind: "passed", unstable: ["once"] });
    const copies = started.map(({ cwd }) => cwd);
    assert.equal(copies.length, 5, "the start of the round is not looked at");
    assert.equal(new Set(copies).size, 2, "the second run has a copy and a setup of its own");
    const broken = js("broken", `${UNFIXED} console.log("no"); process.exit(1)`);
    assert.deepEqual(await check({ commands: [flaky("once", 1), broken] }), {
      ...{ kind: "failed", name: "broken", output: "no\n", unstable: ["once"] },
    });
  });

  it("a command that repairs what it checks does not pass the second time", async () => {
    const repairs = js(
      "repairs",
      `${UNFIXED} const fs = require("fs"); if (fs.existsSync("made")) process.exit(0); fs.writeFileSync("made", ""); process.exit(1);`,
    );
    const run = await check({ commands: [repairs] });
    assert.deepEqual(run, { kind: "failed", name: "repairs", output: "" });
  });

  it("does not blame the fix for a command that fails without it too, whatever else it broke", async () => {
    const build = js("build", 'require("fs").renameSync("installed", "built")');
    const old = js("old", 'require("fs").statSync("built"); process.exit(1)');
    const run = await check({ setup: [INSTALL], commands: [build, old, READS] });
    assert.deepEqual(run, { kind: "not-the-fix", name: "old" });
    const copies = started.map(({ cwd }) => cwd);
    assert.equal(
      copies.length,
      9,
      "three times the setup and every command up to the one that failed",
    );
    assert.equal(new Set(copies).size, 3, "each time in a copy of its own");
  });

  it("is undecided when a command before the failed one gives another answer than before", async () => {
    // Passes in its first run and fails in its second.
    const at = JSON.stringify(path.join(root.dir, "seen"));
    const turns = js(
      "turns",
      `const fs = require("fs"); if (fs.existsSync(${at})) process.exit(1); fs.writeFileSync(${at}, "");`,
    );
    const run = await check({ commands: [turns, js("broken", "process.exit(1)")] });
    const obstacle = { name: "turns", why: "unstable" };
    assert.deepEqual(run, { kind: "undecided", name: "broken", obstacle });
  });

  it("is undecided when the second run or the run without the fix gives no answer", async () => {
    const undecided = (name: string, at: string, why: string) => ({
      ...{ kind: "undecided", name, obstacle: { name: at, why } },
    });
    const hangs = "setInterval(() => {}, 1000)";
    const isFixed = 'require("fs").readFileSync("src/a.txt", "utf8") === "fixed\\n"';
    // Long enough for a run that ends by itself, also on a busy machine.
    const slow = js("slow", `if (${isFixed}) process.exit(1); ${hangs}`, 10_000);
    assert.deepEqual(await check({ commands: [slow] }), undecided("slow", "slow", "stopped"));
    const hangsNext = flaky("hangs-next", 1, hangs);
    const second = { ...hangsNext, timeoutMs: 10_000 };
    assert.deepEqual(
      await check({ commands: [second] }),
      undecided("hangs-next", "hangs-next", "stopped"),
    );
    const install = js("install", `if (!(${isFixed})) process.exit(1)`);
    const broken = js("broken", "process.exit(1)");
    assert.deepEqual(
      await check({ setup: [install], commands: [broken] }),
      undecided("broken", "install", "setup-failed"),
    );
    // The own limit of the command is a minute; the time for the comparison ends first.
    const long = js("long", `if (${isFixed}) process.exit(1); ${hangs}`);
    assert.deepEqual(
      await check({ commands: [long], recheckMs: 3_000 }),
      undecided("long", "long", "out-of-time"),
    );
    assert.deepEqual(
      await check({ commands: [broken], recheckMs: 0 }),
      undecided("broken", "broken", "out-of-time"),
    );
  });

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
    const elsewhere = path.join(root.dir, "elsewhere.xml");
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
    const at = JSON.stringify(path.join(root.dir, "turn"));
    const turns = suite(
      "unit",
      `const again = fs.existsSync(${at}); fs.writeFileSync(${at}, ""); t.a = again; t.b = !again`,
    );
    assert.deepEqual(await checkProved({ commands: [turns] }), {
      ...{ kind: "undecided", name: "unit", obstacle: { name: "unit", why: "tests-unstable" } },
    });
  });

  it("gives the second run and the run without the fix a time of their own", async () => {
    // Each takes more than half of the time, the setup included.
    const wait = "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2500);";
    const setup = [js("install", wait)];
    const broken = js("broken", `${wait} process.exit(1)`);
    const run = await check({ setup, commands: [broken], recheckMs: 9_000 });
    assert.deepEqual(run, { kind: "not-the-fix", name: "broken" });
  });

  it("cannot tell when a command does not start, runs too long, or the setup fails", async () => {
    const missing = { name: "missing", run: ["no-such-program-anywhere"], timeoutMs: 60_000 };
    const slow = js("slow", "setInterval(() => {}, 1000)", 1_500);
    const broken = js("install", "process.exit(1)");
    const unknown = (name: string, why: string) => ({ kind: "unknown", name, why });
    assert.deepEqual(await check({ commands: [missing] }), unknown("missing", "not-started"));
    assert.deepEqual(await check({ commands: [slow] }), unknown("slow", "stopped"));
    const failed = await check({ setup: [broken], commands: [READS] });
    assert.deepEqual(failed, unknown("install", "setup-failed"));
  });

  it("keeps the copy while a command that could not be ended may still use it", async () => {
    const commands = [js("first", ""), js("second", "")];
    const never = new AbortController().signal;
    const run = await check({ commands }, undefined, undefined, never, true);
    assert.deepEqual(run, { kind: "unknown", name: "first", why: "stopped" });
  });

  it("runs nothing without commands or without a commit", async () => {
    assert.deepEqual(await check({ setup: [READS] }), { kind: "none" });
    assert.deepEqual(await check({ commands: [READS] }, null), { kind: "none" });
    assert.deepEqual(started, []);
  });

  it("hands a command no credential of the host", async () => {
    const dump = js("dump", `${UNFIXED} console.log(JSON.stringify(process.env)); process.exit(1)`);
    const run = await check({ commands: [dump], maxOutputChars: 100_000 });
    assert.equal(run.kind, "failed");
    assert.ok(run.kind === "failed" && run.output.includes("PATH"));
    assert.ok(run.kind === "failed" && !run.output.includes(PLANTED));
  });

  it("has no result when the job is stopped, whether the command ends or not", async () => {
    for (const stuck of [false, true]) {
      started = [];
      const stop = new AbortController();
      const slow = js("slow", "setInterval(() => {}, 1000)");
      const waiting = check({ commands: [slow] }, undefined, undefined, stop.signal, stuck);
      const poll = setInterval(() => {
        if (started.length > 0) stop.abort();
      }, 50);
      await assert.rejects(waiting, { name: "AbortError" }).finally(() => {
        clearInterval(poll);
      });
    }
  });
});

it("reads the commands from the configuration, and none when verify_checks is off", () => {
  const settings = (fix: Record<string, unknown>) => {
    const commands = [
      { name: "lint", run: ["pnpm", "lint"], timeout: "2m" },
      { name: "test", run: ["pnpm", "test", "--out={report}"], report: "junit" },
    ];
    const setup = [{ name: "install", run: ["pnpm", "install"] }];
    const base = minimal();
    const defaults = {
      ...(base["defaults"] as Record<string, unknown>),
      checks: { commands, setup, failure_log_limit: "4KB" },
      fix,
    };
    const config = parseConfig({ ...base, defaults });
    const [repo] = Object.values(config.repos);
    assert.ok(repo !== undefined);
    const ref = { forgeId: repo.forge, slug: repo.slug, id: "1" };
    for (const other of [
      { ...ref, forgeId: "other" },
      { ...ref, slug: "octo-org/unlisted" },
    ]) {
      assert.throws(() => fixChecksFor(config, other), /not configured on this forge/u);
    }
    return fixChecksFor(config, ref);
  };
  const on = settings({});
  assert.deepEqual(on.commands, [
    { name: "lint", run: ["pnpm", "lint"], timeoutMs: 120_000 },
    ...[
      {
        name: "test",
        run: ["pnpm", "test", "--out={report}"],
        timeoutMs: 900_000,
        report: "junit",
      },
    ],
  ]);
  assert.deepEqual(
    on.setup.map(({ name }) => name),
    ["install"],
  );
  assert.equal(on.maxOutputChars, 4_096);
  assert.equal(on.recheckMs, 1_800_000);
  assert.equal(on.knownFailures, "push");
  assert.deepEqual(settings({ verify_checks: false }).commands, []);
});

it("wants the place of the report and its format together", () => {
  const errors = (command: Record<string, unknown>) => {
    const base = minimal();
    const checks = { commands: [{ name: "test", ...command }] };
    const defaults = { ...(base["defaults"] as Record<string, unknown>), checks };
    return () => parseConfig({ ...base, defaults });
  };
  assert.doesNotThrow(errors({ run: ["node", "{report}"], report: "jest-json" }));
  for (const command of [
    { run: ["node", "--test"], report: "junit" },
    { run: ["node", "{report}"] },
    { run: ["{report}"], report: "junit" },
  ]) {
    assert.throws(errors(command), /belong together/u);
  }
});

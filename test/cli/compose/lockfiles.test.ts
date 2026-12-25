import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { composeCheckouts } from "../../../src/cli/compose/checkouts.js";
import { toLockfileRules } from "../../../src/cli/compose/lockfiles.js";
import { parseConfig } from "../../../src/config/parse.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { SyncCheckout } from "../../../src/pipeline/handlers/syncPorts.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import type { ProcessHost, SpawnSpec } from "../../../src/runners/types.js";
import type { LockfileRegeneration } from "../../../src/workspace/types.js";
import { minimal } from "../../config/fixtures.js";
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
const LOCK = "pkg/deps.lock";

/** An invented package manager: writes a lockfile from the manifest beside it. */
const PM = [
  'const fs = require("node:fs");',
  'const dep = fs.readFileSync("deps.json", "utf8").trim();',
  'console.log("resolving");',
  'fs.writeFileSync("deps.lock", "lock of " + dep + "\\n");',
].join("\n");
const rule = (script: string, timeoutMs = 60_000): LockfileRegeneration => ({
  ...{ lockfile: LOCK, command: [process.execPath, "-e", script], timeoutMs },
});

describe("the lockfile rebuild", () => {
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

  interface Scene {
    readonly checkout: SyncCheckout;
    /** The text of a file of a commit on the pushed branch. */
    readonly at: (head: string, file: string) => Promise<string>;
    readonly started: SpawnSpec[];
    readonly activity: () => number;
    readonly log: MemoryLogger;
  }

  /** A pull request whose branch and base both changed the lockfile, in a real checkout. */
  const scene = async (
    rules: readonly LockfileRegeneration[],
    use: (s: Scene) => Promise<void>,
    more: {
      readonly ours?: Record<string, string>;
      readonly theirs?: Record<string, string>;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<void> => {
    const host = new FakeCodeHost();
    host.addRepo("octo-org/widgets");
    Object.assign(host.repo, { cloneUrl: () => origin.url });
    const log = new MemoryLogger();
    const guarded = guardWrites(host, () => "live", { log });
    const real = createNodeProcessHost();
    const started: SpawnSpec[] = [];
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
      ...{ ...roots, forges: { get: () => guarded }, tracker, clock: systemClock, log },
      artifacts: { save: () => Promise.reject(new Error("no work is preserved here")) },
      shadowCommits: {
        save: () => Promise.reject(new Error("no commit is stored here")),
        read: () => Promise.resolve(null),
      },
      ...{ hostname: "host-a", identity: TEST_IDENTITY, maxPatchBytes: 100_000 },
      hostEnv: { ...process.env, HAIL_APP_KEY: PLANTED, GH_TOKEN: PLANTED, WIDGET: PLANTED },
      pushPolicyFor: () => TEST_POLICY,
      lockfilesFor: () => rules,
      rebuild: {
        ...{ processHost, tracker, platform: process.platform },
        programs: rules.flatMap(({ command }) => command?.slice(0, 1) ?? []),
      },
    });
    const branch = `topic-${String((branchNo += 1))}`;
    const baseBranch = `${branch}-base`;
    await origin.branch(baseBranch, "main");
    const seed = { "pkg/deps.json": "seed\n", [LOCK]: "seed\n", ".gitignore": "cache/\n" };
    await origin.commit(baseBranch, seed, "seed");
    await origin.branch(branch, baseBranch);
    const ours = { "pkg/deps.json": "ours\n", [LOCK]: "lock of ours\n", ...more.ours };
    const headSha = await origin.commit(branch, ours, "work");
    await origin.commit(baseBranch, { [LOCK]: "lock of theirs\n", ...more.theirs }, "base");
    let activity = 0;
    const checkout = await ports.syncCheckouts.acquire({
      pull: host.addPr({ slug: "octo-org/widgets", headBranch: branch, baseBranch, headSha }),
      ...{ headSha, threadKey: "octo-org/widgets#7", jobId: "job-1" },
      signal: more.signal ?? new AbortController().signal,
      onActivity: () => {
        activity += 1;
      },
    });
    assert.ok(!("movedTo" in checkout));
    try {
      const at = async (head: string, file: string): Promise<string> =>
        (await root.git.run(["show", `${head}:${file}`], { cwd: origin.url })).stdout;
      await use({ checkout, at, started, activity: () => activity, log });
    } finally {
      await checkout.release();
      // Whatever happened: no directory and no ledger row is left.
      assert.deepEqual(await readdir(path.join(roots.workRoot, "jobs")), []);
      assert.deepEqual(tracker.active(), []);
    }
  };

  it("rebuilds a conflicted lockfile from the merged manifest, and pushes it with the merge", async () => {
    await scene([rule(PM)], async ({ checkout, at, started, activity }) => {
      const merged = await checkout.mergeBase();
      assert.ok(merged.kind === "merged");
      assert.equal((await checkout.push("send")).kind, "pushed");
      assert.equal(await at(merged.head, LOCK), "lock of ours\n");
      assert.equal(started.length, 1);
      assert.ok(activity() > 0);
      const [spec] = started;
      assert.ok(spec);
      // Beside the lockfile, in a tree that is not the one an agent works in.
      assert.equal(path.basename(spec.cwd), "pkg");
      assert.equal(spec.cwd.startsWith(checkout.cwd), false);
      assert.equal(JSON.stringify(spec.env).includes(PLANTED), false);
      assert.notEqual(spec.env["HOME"], process.env["HOME"] ?? "");
    });
  });

  it("gives the command nothing an agent left that the merge does not hold", async () => {
    const script =
      `${PM}\nif (fs.existsSync("../cache/left") || fs.existsSync("../.git")) process.exit(3);\n` +
      // Files git ignores may come and go: they are dropped with the tree.
      'fs.mkdirSync("../cache", { recursive: true }); fs.writeFileSync("../cache/own", "x");';
    const both = { ours: { "src/a.txt": "ours\n" }, theirs: { "src/a.txt": "theirs\n" } };
    await scene(
      [rule(script)],
      async ({ checkout, at }) => {
        assert.equal((await checkout.mergeBase()).kind, "conflict");
        const open = await checkout.openConflict();
        assert.deepEqual([open.lockfiles, open.regenerates], [[LOCK], true]);
        await mkdir(path.join(checkout.cwd, "cache"));
        await writeFile(path.join(checkout.cwd, "cache", "left"), "x");
        await writeFile(path.join(checkout.cwd, "src", "a.txt"), "both\n");
        const done = await checkout.conclude();
        assert.ok(done.kind === "merged", JSON.stringify(done));
        assert.equal((await checkout.push("send")).kind, "pushed");
        assert.equal(await at(done.head, LOCK), "lock of ours\n");
      },
      both,
    );
  });

  for (const [what, script, result] of [
    ["fails", "process.exit(1);", "command-failed"],
    ["changes another file", `${PM}\nfs.writeFileSync("deps.json", "x");`, "changed-other-files"],
    ["adds a file", `${PM}\nfs.writeFileSync("../new.txt", "x");`, "changed-other-files"],
    ["deletes the lockfile", 'require("node:fs").rmSync("deps.lock");', "no-lockfile"],
  ] as const) {
    it(`takes nothing and asks a person when the command ${what}`, async () => {
      await scene([rule(script)], async ({ checkout, log }) => {
        assert.equal((await checkout.mergeBase()).kind, "conflict");
        const results = log.events
          .filter(({ name }) => name === "lockfile.rebuild")
          .map(({ fields }) => fields["result"]);
        assert.deepEqual(results, [result]);
        const open = await checkout.openConflict();
        assert.deepEqual([open.files, open.lockfiles], [[], [LOCK]]);
        await assert.rejects(checkout.push("send"), /no base merge/u);
      });
    });
  }

  it("starts nothing when the pull request changes the package manager's settings", async () => {
    const settings = { ".yarn/releases/pm.cjs": "changed\n" };
    await scene(
      [rule(PM)],
      async ({ checkout, started }) => {
        assert.equal((await checkout.mergeBase()).kind, "conflict");
        assert.equal(started.length, 0);
      },
      { ours: settings },
    );
    // What the base branch brings in is its own business.
    await scene(
      [rule(PM)],
      async ({ checkout }) => {
        assert.equal((await checkout.mergeBase()).kind, "merged");
      },
      { theirs: settings },
    );
  });

  it("compares the settings in files that change for good reasons too", async () => {
    const file = "pnpm-workspace.yaml";
    const base = "packages: [pkg]\ncatalog: { gadget: ^1.0.0 }\n";
    const theirs = { [file]: base, "package.json": '{"packageManager":"pnpm@10.0.0"}' };
    for (const [ours, runs] of [
      [{ [file]: base, "package.json": theirs["package.json"] }, 1],
      [{ [file]: `${base}pnpmfile: hooks.cjs\n`, "package.json": theirs["package.json"] }, 0],
      [{ [file]: base, "package.json": '{"packageManager":"pnpm@10.0.1"}' }, 0],
    ] as const) {
      await scene(
        [rule(PM)],
        async ({ checkout, started }) => {
          const first = await checkout.mergeBase();
          if (first.kind === "conflict") {
            const open = await checkout.openConflict();
            for (const { path: name } of open.files) {
              const text = Object.entries(ours).find(([key]) => key === name)?.[1] ?? "";
              await writeFile(path.join(checkout.cwd, name), text);
            }
            const done = await checkout.conclude();
            assert.equal(done.kind, runs === 0 ? "unresolved" : "merged");
          }
          assert.equal(started.length, runs);
        },
        { ours, theirs },
      );
    }
  });

  it("starts the program found when the worker started, never one from the checkout", async () => {
    const byName = { ...rule(PM), command: ["node", "-e", PM] };
    const planted = { "pkg/node": "planted\n", "pkg/node.cmd": "planted\n" };
    await scene(
      [byName],
      async ({ checkout, started }) => {
        assert.equal((await checkout.mergeBase()).kind, "merged");
        const [spec] = started;
        assert.ok(spec !== undefined && path.isAbsolute(spec.command), spec?.command);
        assert.equal(spec.command.startsWith(root.dir), false);
      },
      { ours: planted },
    );
    for (const program of ["widget-pm-that-does-not-exist", "./widget-pm", "pkg/widget-pm"]) {
      await scene(
        [{ lockfile: LOCK, command: [program] }],
        async ({ checkout, started, log }) => {
          assert.equal((await checkout.mergeBase()).kind, "conflict");
          assert.equal(started.length, 0);
          // Known before a model is asked: this lockfile needs a person.
          assert.equal((await checkout.openConflict()).regenerates, false);
          assert.ok(log.names().includes("lockfile.program-missing"));
        },
        { ours: { "pkg/widget-pm": "planted\n", "widget-pm": "planted\n" } },
      );
    }
  });

  it("stops a command at its time limit", async () => {
    await scene([rule("setInterval(() => {}, 1000);", 500)], async ({ checkout }) => {
      assert.equal((await checkout.mergeBase()).kind, "conflict");
    });
  });

  it("ends the command with the job", async () => {
    const stop = new AbortController();
    await scene(
      [rule("console.log(1); setInterval(() => {}, 1000);")],
      async ({ checkout, started }) => {
        const merging = checkout.mergeBase();
        const poll = setInterval(() => {
          if (started.length > 0) stop.abort();
        }, 20);
        await assert.rejects(merging);
        clearInterval(poll);
      },
      { signal: stop.signal },
    );
  });

  it("a known lockfile without a command starts nothing and is left to a person", async () => {
    await scene([{ lockfile: "deps.lock" }], async ({ checkout, started }) => {
      assert.equal((await checkout.mergeBase()).kind, "conflict");
      const open = await checkout.openConflict();
      assert.deepEqual([open.files, open.lockfiles, open.regenerates], [[], [LOCK], false]);
      assert.equal(started.length, 0);
    });
  });

  it("lays out a lockfile whose lines merge but whose rebuild failed", async () => {
    const lines = (first: string, last: string): string => `${first}\nb\nc\nd\ne\nf\n${last}\n`;
    const far = "pkg/far.lock";
    const failing = { ...rule("process.exit(1);"), lockfile: far };
    await scene(
      [failing],
      async ({ checkout }) => {
        // The fork point has no such file, so both sides add the same one and it merges.
        assert.equal((await checkout.mergeBase()).kind, "conflict");
        const open = await checkout.openConflict();
        assert.deepEqual([open.files, open.lockfiles], [[], [far]]);
      },
      {
        ours: { [LOCK]: "same\n", [far]: lines("a", "g") },
        theirs: { [LOCK]: "same\n", [far]: lines("a", "g") },
      },
    );
  });
});

describe("toLockfileRules", () => {
  const rulesOf = (sync: unknown) => {
    const raw = minimal({ repos: { "octo-org/widgets": { sync } } });
    const repo = parseConfig(raw).repos["octo-org/widgets"];
    assert.ok(repo);
    return toLockfileRules(repo);
  };

  it("puts the operator's commands first and knows the other lockfiles without one", () => {
    const regenerate = ["pnpm", "install", "--lockfile-only"];
    const rules = rulesOf({ lockfiles: [{ path: "pnpm-lock.yaml", regenerate, timeout: "2m" }] });
    assert.deepEqual(rules[0], {
      ...{ lockfile: "pnpm-lock.yaml", command: regenerate, timeoutMs: 120_000 },
    });
    assert.deepEqual(
      rules.find(({ lockfile }) => lockfile === "yarn.lock"),
      { lockfile: "yarn.lock" },
    );
    assert.equal(
      rulesOf({}).some(({ command }) => command !== undefined),
      false,
    );
  });
});

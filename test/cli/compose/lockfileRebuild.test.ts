import assert from "node:assert/strict";
import { mkdir, readdir } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { createLockfileRebuild } from "../../../src/cli/compose/lockfileRebuild.js";
import type { RebuildJob } from "../../../src/cli/compose/lockfileRebuild.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import type { ProcessHost, SpawnSpec } from "../../../src/runners/types.js";
import { sealGitDir } from "../../../src/workspace/agentRepo.js";
import type { Workspace } from "../../../src/workspace/types.js";
import { MemoryLogger } from "../../fakes/logger.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import type { TempRoot } from "../../workspace/support/harness.js";
import {
  commitFiles,
  makeTempRoot,
  systemClock,
  TEST_IDENTITY,
} from "../../workspace/support/harness.js";

const PLANTED = "planted-value-nobody-may-see";
const LOCK = "pkg/deps.lock";
/** An invented package manager: writes a lockfile from the manifest beside it. */
const PM = [
  'const fs = require("node:fs");',
  'const dep = fs.readFileSync("deps.json", "utf8").trim();',
  'console.log("resolving");',
  'fs.writeFileSync("deps.lock", "lock of " + dep + "\\n");',
].join("\n");
const BASE = { "pkg/deps.json": "theirs\n", [LOCK]: "lock of theirs\n", ".gitignore": "cache/\n" };

type Files = Readonly<Record<string, string>>;
interface Scene {
  readonly base?: Files;
  readonly merged?: Files;
  readonly job?: Partial<RebuildJob>;
  readonly rule?: Partial<RebuildJob["rule"]>;
}

describe("the rebuild of a lockfile", () => {
  let root: TempRoot;
  let no = 0;
  before(async () => {
    root = await makeTempRoot();
  });
  after(() => root.dispose());

  /** Runs `script` on a merge that has `merged` where the base branch has `base`. */
  const rebuild = async (
    script: string,
    { base = {}, merged = {}, job = {}, rule = {} }: Scene = {},
  ) => {
    const { git } = root;
    const dir = path.join(root.dir, `scene-${String((no += 1))}`);
    const at = { repo: path.join(dir, "repo"), jobs: path.join(dir, "jobs") };
    const hostDir = path.join(dir, "host");
    for (const made of [dir, at.repo, at.jobs, hostDir]) await mkdir(made);
    await git.run(["init", "--quiet", "--initial-branch=main", "--", at.repo], { cwd: dir });
    const theirs = await commitFiles(git, at.repo, { ...BASE, ...base }, "base");
    const files = { "pkg/deps.json": "ours\n", ...merged };
    const head = await commitFiles(git, at.repo, files, "merged");
    const gitDir = path.join(at.repo, ".git");
    const text = (args: readonly string[]) => git.text(args, { cwd: hostDir, gitDir });
    const tree = await text(["rev-parse", `${head}^{tree}`]);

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
    const log = new MemoryLogger();
    const workspace = {
      ...{ gitDir, gitDirSeal: await sealGitDir(gitDir), hostDir },
      threadKey: "octo-org/widgets#7",
    };
    const run = createLockfileRebuild({
      ...{ git, tracker, log, processHost, clock: systemClock, hostname: "host-a" },
      ...{ layout: { root: dir, jobs: at.jobs }, identity: TEST_IDENTITY },
      platform: process.platform,
      hostEnv: { ...process.env, CI: "true", HAIL_APP_KEY: PLANTED, GH_TOKEN: PLANTED },
    });
    try {
      const blob = await run({
        workspace: workspace as unknown as Workspace,
        ...{ tree, theirs, lockfile: LOCK, jobId: "1", signal: new AbortController().signal },
        rule: { lockfile: LOCK, command: [process.execPath, "-e", script], ...rule },
        ...job,
      });
      const written = blob === null ? null : await text(["cat-file", "blob", blob]);
      const said = log.events.find(({ name }) => name === "lockfile.rebuild")?.fields;
      return { written, started, result: said?.["result"], others: said?.["other_files"] };
    } finally {
      // Whatever happened: no directory and no ledger row is left.
      assert.deepEqual(await readdir(at.jobs), []);
      assert.deepEqual(tracker.active(), []);
    }
  };

  it("runs the command beside the lockfile, in a clean copy without a credential", async () => {
    let lines = 0;
    const onActivity = () => {
      lines += 1;
    };
    const script = `${PM}\nif (fs.existsSync("../.git")) process.exit(3);`;
    const { written, started, others } = await rebuild(script, { job: { onActivity } });
    assert.equal(written, "lock of ours");
    assert.equal(others, 0);
    assert.ok(lines > 0);
    const [spec, ...more] = started;
    assert.ok(spec !== undefined && more.length === 0);
    assert.equal(path.basename(spec.cwd), "pkg");
    assert.equal(JSON.stringify(spec.env).includes(PLANTED), false);
    assert.equal(spec.env["CI"], undefined);
    assert.notEqual(spec.env["HOME"], process.env["HOME"] ?? "");
  });

  it("takes only the lockfile, and counts what else the command changed", async () => {
    const script =
      `${PM}\nfs.writeFileSync("deps.json", "x"); fs.writeFileSync("../new.txt", "x");` +
      // Ignored files are not even counted.
      'fs.mkdirSync("../cache"); fs.writeFileSync("../cache/own", "x");';
    const { written, others } = await rebuild(script);
    assert.equal(written, "lock of ours");
    assert.equal(others, 2);
  });

  it("takes nothing from a command that fails, runs too long or leaves no plain file of a fair size", async () => {
    const gone = 'require("node:fs").rmSync("deps.lock");';
    const replaced = `${gone} require("node:fs").mkdirSync("deps.lock");`;
    for (const [script, result, timeoutMs] of [
      [`${PM}\nprocess.exit(1);`, "command-failed", 60_000],
      ["setInterval(() => {}, 1000);", "command-failed", 500],
      [gone, "no-lockfile", 60_000],
      [replaced, "no-lockfile", 60_000],
      ['require("node:fs").truncateSync("deps.lock", 20 * 1024 * 1024 + 1);', "too-large", 60_000],
    ] as const) {
      const done = await rebuild(script, { rule: { timeoutMs } });
      assert.deepEqual([done.written, done.result], [null, result], script);
    }
  });

  it("starts nothing when the pull request changes a setting of the tool, or none can be read", async () => {
    const yarn = { ".yarn/releases/pm.cjs": "changed\n" };
    const workspace = "packages: [pkg]\n";
    const file = "pnpm-workspace.yaml";
    const scenes: readonly Scene[] = [
      { merged: yarn },
      {
        base: { [file]: workspace },
        merged: { [file]: `${workspace}registry: https://registry.invalid/\n` },
      },
      { base: { [file]: workspace }, merged: { [file]: "packages: [" } },
    ];
    for (const scene of scenes) {
      const done = await rebuild(PM, scene);
      assert.deepEqual([done.result, done.started.length], ["tool-settings-changed", 0]);
    }
    // What the base branch already has is its own business, and so is dependency data.
    const allowed = await rebuild(PM, {
      base: { ...yarn, [file]: workspace },
      merged: { [file]: `${workspace}catalog: { gadget: ^1.0.0 }\n` },
    });
    assert.equal(allowed.written, "lock of ours");
  });

  it("starts no program that is not a full path, and none for a file that is not there", async () => {
    for (const command of [[], ["node", "-e", PM], ["./widget-pm"]]) {
      const merged = { "pkg/widget-pm": "planted\n" };
      const done = await rebuild(PM, { merged, rule: { command } });
      assert.deepEqual([done.result, done.started.length], ["no-program", 0]);
    }
    const absent = await rebuild(PM, { job: { lockfile: "pkg/other.lock" } });
    assert.deepEqual([absent.result, absent.started.length], ["no-lockfile", 0]);
  });

  it("ends the command with the job", async () => {
    const stop = new AbortController();
    const onActivity = () => {
      stop.abort();
    };
    const script = 'console.log("started"); setInterval(() => {}, 1000);';
    await assert.rejects(rebuild(script, { job: { signal: stop.signal, onActivity } }));
  });
});

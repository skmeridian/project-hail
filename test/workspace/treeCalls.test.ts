import assert from "node:assert/strict";
import { appendFile, lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { guardWrites } from "../../src/forge/writeGuard.js";
import { MirrorCache } from "../../src/workspace/cache.js";
import { applyPreservedWork, captureWork } from "../../src/workspace/capture.js";
import { readCarryFacts } from "../../src/workspace/carry.js";
import { readChangeFacts } from "../../src/workspace/changeFacts.js";
import { withCleanTree } from "../../src/workspace/cleanTree.js";
import { bundleCommit, unbundleCommit } from "../../src/workspace/commitBundle.js";
import { commitChange } from "../../src/workspace/commitChange.js";
import { GitRunner } from "../../src/workspace/git.js";
import { KeyedLock } from "../../src/workspace/lock.js";
import { GitWorkspaceManager } from "../../src/workspace/manager.js";
import { isInside, resolveWorkRoot } from "../../src/workspace/paths.js";
import { writeScanTree } from "../../src/workspace/scanTrees.js";
import {
  assertTreeCall,
  TREE_COMMANDS,
  withSubmodulesSettled,
} from "../../src/workspace/treeCalls.js";
import type { PushAuth, Workspace } from "../../src/workspace/types.js";
import { changeAgainst, placeCommit } from "../../src/workspace/unpushedCheckout.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import type { Origin, TempRoot } from "./support/harness.js";
import {
  makeOrigin,
  makeTempRoot,
  memoryAdvisory,
  MemoryTracker,
  RecordingExec,
  systemClock,
  TEST_IDENTITY,
} from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig, MemoryArtifacts } from "./support/rig.js";
import type { Traps } from "./support/traps.js";
import { makeTraps, TRAP_ATTRIBUTES } from "./support/traps.js";

describe("assertTreeCall", () => {
  it("refuses a command that is not on the list, and anything that talks to a remote", () => {
    for (const command of ["add", "status", "stash", "submodule", "diff", "grep", "fetch", ""]) {
      assert.throws(() => assertTreeCall([command], false), TypeError, command);
    }
    for (const command of TREE_COMMANDS) {
      assert.throws(() => assertTreeCall([command], true), TypeError, command);
    }
  });

  it("compares files of the tree only without submodules", () => {
    assert.throws(() => assertTreeCall(["diff-files", "--raw"], false), TypeError);
    assert.doesNotThrow(() => assertTreeCall(["diff-files", "--ignore-submodules=all"], false));
  });

  it("settles what a command does about submodules, before what the caller says", () => {
    assert.deepEqual(withSubmodulesSettled(["diff", "--raw", "a", "b"]), [
      ...["diff", "--ignore-submodules=none", "--raw", "a", "b"],
    ]);
    for (const command of ["fetch", "push"]) {
      assert.deepEqual(withSubmodulesSettled([command, "--", "x"]), [
        ...[command, "--recurse-submodules=no", "--", "x"],
      ]);
    }
    assert.deepEqual(withSubmodulesSettled(["rev-parse", "HEAD"]), ["rev-parse", "HEAD"]);
    assert.deepEqual(withSubmodulesSettled([]), []);
  });
});

/** Runs every host operation on a tree that holds repositories which name programs. */
describe("host git in a tree with other repositories in it", () => {
  let root: TempRoot;
  let origin: Origin;
  let traps: Traps;
  let rig: HostRig;
  let auth: PushAuth;
  /** The git under test; `root.git` prepares and plays the agent. */
  let git: GitRunner;
  const exec = new RecordingExec();
  /** Working trees that were not the host's alone. */
  const planted: string[] = [];
  const fakeHost = new FakeCodeHost();
  const liveHost = guardWrites(fakeHost, () => "live", {
    log: new MemoryLogger(),
  });

  /** Commits files and a submodule entry in the seed clone and pushes them. */
  const push = async (
    branch: string,
    files: Record<string, string>,
    inner?: string,
  ): Promise<string> => {
    const at = { cwd: origin.seed };
    await root.git.run(["checkout", "--quiet", branch], at);
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(origin.seed, name);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, text, "utf8");
      await root.git.run(["add", "--", name], at);
    }
    if (inner !== undefined) {
      await root.git.run(["update-index", "--add", "--cacheinfo", `160000,${inner},sub`], at);
    }
    await root.git.run(["commit", "--quiet", "-m", "work"], {
      ...at,
      identity: TEST_IDENTITY,
    });
    await root.git.run(["push", "--quiet", "origin", `HEAD:refs/heads/${branch}`], at);
    return root.git.text(["rev-parse", "HEAD"], at);
  };
  const plant = async (workspace: Workspace): Promise<void> => {
    planted.push(workspace.path);
    await traps.plant(path.join(workspace.path, "sub"), "submodule");
    await traps.plant(path.join(workspace.path, "deps", "planted"), "planted");
    await traps.arm(path.join(workspace.path, ".git", "config"), "agent");
  };
  const quiet = async <T>(what: string, run: () => Promise<T>): Promise<T> => {
    const result = await run();
    assert.deepEqual(await traps.sprung(), [], what);
    return result;
  };
  const seed = { "a.txt": "a\n", "deps.json": "{}\n", "deps.lock": "base\n" };
  let baseSha: string;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    traps = await makeTraps(root.dir, root.git);
    const home = path.join(root.dir, "trapped-home");
    await mkdir(home);
    await traps.arm(path.join(home, ".gitconfig"), "machine");
    git = new GitRunner({
      exec,
      hostEnv: {
        ...process.env,
        ...{ HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home },
        GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig"),
        GIT_CONFIG_SYSTEM: path.join(home, ".gitconfig"),
        GIT_EXTERNAL_DIFF: "exit 3",
      },
    });
    baseSha = await push(
      "main",
      {
        ...seed,
        ".gitattributes": TRAP_ATTRIBUTES,
        ".gitmodules":
          '[submodule "sub"]\n\tpath = sub\n\turl = ssh://git.invalid/octo-org/inner\n\tignore = none\n\tfetchRecurseSubmodules = true\n',
      },
      traps.commits[0],
    );
    rig = await makeHostRig({ ...root, git }, origin, "work");
    const repo = fakeHost.addRepo("octo-org/widgets");
    auth = {
      url: origin.url,
      credentials: await liveHost.identity.pushCredentials(repo),
    };
  });
  after(async () => {
    await root.dispose();
  });

  it("has traps that work", async () => {
    const dir = path.join(root.dir, "control");
    await traps.plant(dir, "control");
    const at = { cwd: dir, okExitCodes: [0, 1, 128] };
    // Plain git, as an unprotected host would start it: no options, no chosen environment.
    const plain = async (...args: string[]): Promise<void> => {
      await new RecordingExec().run({
        ...{
          command: "git",
          args,
          cwd: dir,
          timeoutMs: 60_000,
          maxOutputBytes: 1_000_000,
        },
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: dir,
          GIT_CONFIG_NOSYSTEM: "1",
        },
        stdin: "protocol=https\nhost=git.invalid\n\n",
      });
    };
    await plain("status");
    await plain("diff");
    await plain("log", "-p", "--no-ext-diff", "--textconv");
    await plain("fetch");
    await plain("credential", "fill");
    await plain("update-ref", "refs/heads/other", "HEAD");
    const sprung = await traps.sprung();
    for (const kind of [
      "filter",
      "fsmonitor",
      "external",
      "textconv",
      "ssh",
      "credential",
      "hook",
    ]) {
      assert.ok(sprung.includes(`control-${kind}`), `${kind} did not run: ${sprung.join(", ")}`);
    }
    // The protected runner in the same place, without a repository named: the options alone.
    await git.run(["rev-parse", "HEAD"], at);
    await traps.sprung();
  });

  it("commits, merges, checks and pushes without starting anything", async () => {
    await origin.branch("topic", "main");
    const topic = await push("topic", {
      "src/t.txt": "topic\n",
      "deps.lock": "topic\n",
    });
    const lease = await rig.checkout("topic", topic);
    try {
      const ws = lease.workspace;
      const { host } = rig;
      await quiet("a fresh checkout", () => Promise.resolve());
      await plant(ws);
      const write = (name: string, text: string): Promise<void> =>
        writeFile(path.join(ws.path, name), text, "utf8");
      await write("src/t.txt", "left behind\n");
      await write("deps.json", '{"a":1}\n');
      await write(".gitignore", "*.hidden\n");
      await write("work.hidden", "not seen\n");
      const artifacts = new MemoryArtifacts();
      const capture = {
        git,
        clock: systemClock,
        artifacts,
        maxPatchBytes: 1_000_000,
      };
      await quiet("capture", async () => {
        assert.equal((await captureWork(capture, ws, "budget")).kind, "saved");
      });
      const work = artifacts.saved[0];
      assert.ok(work !== undefined);
      assert.doesNotMatch(Buffer.from(work.patch).toString("utf8"), /planted|Subproject|160000/u);
      await quiet("leftovers", async () => {
        assert.equal(await host.commitLeftovers(ws, "chore: leftovers"), true);
      });
      const [left] = await host.unpushedCommits(ws);
      assert.ok(left !== undefined);
      const named = ["diff", "--name-only", topic, left];
      const plainAt = { cwd: ws.hostDir, gitDir: ws.gitDir };
      assert.equal(await root.git.text(named, plainAt), ".gitignore\ndeps.json\nsrc/t.txt");
      const skipped = rig.log.events.filter(
        (entry) => entry.name === "workspace.leftovers.skipped",
      );
      assert.deepEqual(skipped[0]?.fields, {
        thread: ws.threadKey,
        ...{ ignored_by_new_rules: 1, nested_repositories: 1, moved_submodules: 1 },
      });

      await plant(ws);
      const moved = await push("main", { "deps.lock": "main\n", "b.txt": "b\n" }, traps.commits[1]);
      const tip = await quiet("fetch", () => host.fetchBranch(ws, "main", auth));
      assert.equal(tip, moved);
      await quiet("merge", async () => {
        const merged = await host.mergeBase(ws, "main", auth, {
          regenerate: async ({ lockfile }) => {
            await writeFile(path.join(ws.path, lockfile), "rebuilt\n", "utf8");
            return true;
          },
        });
        assert.equal(merged.kind, "merged");
      });
      const head = await quiet("head", () => host.head(ws));

      const change = { baseSha, lockfiles: [] };
      await quiet("change facts", () => readChangeFacts(git, { ...ws, headSha: head }, change));
      await quiet("carry", () =>
        readCarryFacts(git, {
          ...{ workspace: ws, head, baseTip: tip, maxHops: 2 },
          anchor: { sha: left, origin: "external-review" },
        }),
      );
      await quiet("pending diff", () => host.pendingDiff(ws));
      const baseTip = (): Promise<string> => Promise.resolve(tip);
      await quiet("push check", async () => {
        const checked = await host.checkPush(ws, {
          ...{ host: liveHost, remoteUrl: origin.url, baseTip },
        });
        assert.equal(checked.kind, "shadowed", JSON.stringify(checked));
      });
      const deps = {
        git,
        layout: await layoutOf(rig),
        tracker: rig.tracker,
        clock: systemClock,
        hostname: "host-a",
      };
      const signal = new AbortController().signal;
      const overlays = [{ from: baseSha, covers: (file: string) => file === "b.txt" }];
      await quiet("clean tree", () =>
        withCleanTree(
          deps,
          { workspace: ws, commit: head, jobId: "job-9", signal, overlays },
          (tree) => {
            planted.push(tree.repoDir);
            return Promise.resolve();
          },
        ),
      );
      await quiet("scan tree", () =>
        writeScanTree(
          {
            ...{
              git,
              gitDir: ws.gitDir,
              hostTempDir: path.join(ws.hostDir, "tmp"),
            },
            directory: path.join(ws.hostDir, "scan"),
            kinds: {
              isDependencyFile: (file) => file.endsWith(".json"),
              isConfigFile: () => false,
            },
          },
          head,
          baseSha,
        ),
      );
      const bundled = await quiet("bundle", () =>
        bundleCommit(git, ws, { headSha: head, remoteSha: topic }, { maxBytes: 10_000_000 }),
      );
      assert.ok(bundled !== "too-large");
      await quiet("change", () =>
        commitChange(git, ws, { from: topic, to: head }, { maxBytes: 10_000_000 }),
      );
      const other = await rig.checkout("topic", topic);
      try {
        await plant(other.workspace);
        await quiet("unbundle", () => unbundleCommit(git, other.workspace, bundled));
      } finally {
        await other.release();
      }
      await quiet("push", async () => {
        assert.equal((await host.push(ws, { auth, host: liveHost, baseTip })).kind, "pushed");
      });
    } finally {
      await lease.release();
    }
  });

  it("gives a conflict back, places a commit and applies saved work without starting anything", async () => {
    await origin.branch("conflict", baseSha);
    const topic = await push("conflict", { "src/c.txt": "c\n" }, traps.commits[2]);
    const lease = await rig.checkout("conflict", topic);
    try {
      const ws = lease.workspace;
      await plant(ws);
      await quiet("conflict", async () => {
        const merged = await rig.host.mergeBase(ws, "main", auth);
        assert.equal(merged.kind, "conflict");
        assert.deepEqual("conflictedPaths" in merged && merged.conflictedPaths, ["sub"]);
      });
      await quiet("an open conflict", async () => {
        const theirs = await root.git.text(["rev-parse", "main"], { cwd: origin.seed });
        const open = await rig.host.openConflict(ws, theirs);
        assert.deepEqual(
          open.files.map(({ path: file, text }) => [file, text]),
          [["sub", null]],
        );
        const outcome = await rig.host.concludeMerge(ws);
        assert.ok(outcome.kind === "unresolved");
        assert.deepEqual([...outcome.reasons].sort(), ["not-text", "outside-conflict"]);
        assert.equal(await rig.host.startOver(ws), true);
      });
      const placed = await quiet("placing a commit", () => placeCommit(git, ws, baseSha));
      await quiet("change against the base", async () => {
        const { files } = await changeAgainst(git, { ...ws, headSha: topic }, baseSha);
        assert.deepEqual(files.map((file) => file.path).sort(), ["src/c.txt", "sub"]);
      });
      const patch = Buffer.from("--- /dev/null\n+++ b/saved.txt\n@@ -0,0 +1 @@\n+saved\n");
      await quiet("saved work on a tree with an unknown repository", async () => {
        await plant(placed);
        const outcome = await applyPreservedWork(git, placed, {
          baseSha,
          patch,
        });
        assert.deepEqual(outcome, { kind: "base-mismatch" });
      });
      await quiet("saved work", async () => {
        await root.git.run(["clean", "-ffdxq", "deps"], { cwd: placed.path });
        await traps.sprung();
        const outcome = await applyPreservedWork(git, placed, {
          baseSha,
          patch,
        });
        assert.deepEqual(outcome, { kind: "applied" });
      });
    } finally {
      await lease.release();
    }
  });

  it("prepares a kept checkout again without starting anything", async () => {
    const work = path.join(root.dir, "kept");
    const hostDir = path.join(root.dir, "kept-host");
    await mkdir(work);
    await mkdir(hostDir);
    const shared = {
      ...{
        git,
        layout: await resolveWorkRoot(work, hostDir),
        tracker: new MemoryTracker(),
      },
      ...{
        lock: new KeyedLock(memoryAdvisory()),
        clock: systemClock,
        log: new MemoryLogger(),
      },
      host: "host-a",
    };
    const cache = new MirrorCache({
      ...shared,
      policy: { enabled: true, maxAgeMs: 0, ttlMs: 60_000 },
    });
    const policy = { mode: "per-thread", ttlMs: 60_000 } as const;
    const manager = new GitWorkspaceManager({ ...shared, cache, policy });
    await origin.branch("kept", "main");
    const acquire = async (headSha: string) =>
      manager.acquire({
        ...{
          repo: { forgeId: "main", slug: "octo-org/widgets" },
          branch: "kept",
          headSha,
        },
        ...{
          threadKey: "octo-org/widgets#8",
          owner: { kind: "job", id: "job-8" },
        },
        remoteUrl: origin.url,
      });
    const first = await acquire(await push("kept", { "k.txt": "1\n" }, traps.commits[1]));
    await plant(first.workspace);
    await appendFile(path.join(first.workspace.path, "k.txt"), "left\n");
    await first.release();
    const next = await push("kept", { "k.txt": "2\n" }, traps.commits[2]);
    const second = await quiet("a second job", () => acquire(next));
    assert.equal(second.workspace.reused, true);
    // The host's directory shares files with its object cache; the agent's shares none.
    const objects = path.join(second.workspace.path, ".git");
    for (const entry of await readdir(objects, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = path.join(entry.parentPath, entry.name);
      assert.equal((await lstat(file)).nlink, 1, file);
    }
    await second.release();
  });

  it("saw every command on the list and no other, and never one in the tree unnamed", () => {
    const seen = new Set<string>();
    for (const { args, cwd, env } of exec.calls) {
      let at = 0;
      while (args[at] === "-c") at += 2;
      if (env["GIT_WORK_TREE"] === undefined) {
        const inside = planted.some((tree) => cwd === tree || isInside(tree, cwd));
        assert.equal(inside, false, `git ${args[at] ?? ""} ran in the tree without naming it`);
      } else if (
        !/[\\/]tmp[\\/](?:measure|merge)-[^\\/]+(?:[\\/]empty)?$/u.test(env["GIT_WORK_TREE"])
      ) {
        // The host's own directories for attributes alone are left out: nobody else writes there.
        seen.add(args[at] ?? "");
      }
    }
    assert.deepEqual([...seen].sort(), [...TREE_COMMANDS].sort());
  });
});

async function layoutOf(rig: HostRig) {
  return resolveWorkRoot(rig.workRoot, `${rig.workRoot}-host`);
}

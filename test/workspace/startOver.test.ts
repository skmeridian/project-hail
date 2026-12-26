import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import type { Workspace } from "../../src/workspace/types.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { commitFiles, makeOrigin, makeTempRoot, TEST_IDENTITY } from "./support/harness.js";
import { makeHostRig } from "./support/rig.js";
import type { HostRig } from "./support/rig.js";

const windows = process.platform === "win32";
/** A link to a directory, which on Windows needs no right of its own as a junction. */
const linkDir = (target: string, at: string): Promise<void> =>
  symlink(target, at, windows ? "junction" : "dir");

describe("GitHost: a workspace put back after a setup", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let branchNo = 0;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    rig = await makeHostRig(root, origin, "work");
  });
  after(() => root.dispose());

  /** A workspace that `setup` wrote to, put back, and handed to `look`. */
  const putBack = async (
    setup: (ws: Workspace) => Promise<void>,
    look: (ws: Workspace) => Promise<void>,
  ): Promise<void> => {
    const branch = `topic-${String((branchNo += 1))}`;
    await origin.branch(branch, "main");
    const files = { ".gitignore": "ignored/\n", "src/a.txt": "a\n", "src/deep/b.txt": "b\n" };
    const lease = await rig.checkout(branch, await origin.commit(branch, files, "work"));
    try {
      const ws = lease.workspace;
      await setup(ws);
      assert.equal(await rig.host.startOver(ws), true);
      assert.equal(await rig.host.head(ws), ws.headSha);
      assert.equal(await rig.host.commitLeftovers(ws, "left"), false, "nothing is left over");
      assert.equal(await readFile(path.join(ws.path, "src", "a.txt"), "utf8"), "a\n");
      assert.equal(await readFile(path.join(ws.path, "src", "deep", "b.txt"), "utf8"), "b\n");
      const status = ["status", "--porcelain"];
      assert.equal(await root.git.text(status, { cwd: ws.path }), "", "clean for the agent");
      await look(ws);
    } finally {
      await lease.release();
    }
  };
  const in_ = (ws: Workspace, ...parts: string[]): string => path.join(ws.path, ...parts);

  it("restores files and removes new ones, also those only a new ignore file hid", async () => {
    await putBack(
      async (ws) => {
        await writeFile(in_(ws, "src", "a.txt"), "changed\n");
        await rm(in_(ws, "src", "deep"), { recursive: true });
        await writeFile(in_(ws, "src", "deep"), "a file now\n");
        await mkdir(in_(ws, "more"));
        await writeFile(in_(ws, "more", ".gitignore"), "hidden\n.gitignore\n");
        await writeFile(in_(ws, "more", "hidden"), "");
        await writeFile(in_(ws, "more", "seen"), "");
        await mkdir(in_(ws, "ignored"));
        await writeFile(in_(ws, "ignored", "kept"), "");
      },
      async (ws) => {
        assert.deepEqual(await readdir(in_(ws, "ignored")), ["kept"]);
        await assert.rejects(lstat(in_(ws, "more", "seen")));
      },
    );
  });

  it("takes back commits, staged files, hooks and settings, and none of them runs", async () => {
    const ran = path.join(root.dir, "hook-ran");
    await putBack(
      async (ws) => {
        await commitFiles(root.git, ws.path, { "src/a.txt": "committed\n" }, "by the setup");
        await writeFile(in_(ws, "staged.txt"), "");
        await root.git.run(["update-index", "--add", "staged.txt"], {
          ...{ cwd: ws.path, identity: TEST_IDENTITY },
        });
        const hooks = in_(ws, ".git", "hooks");
        await mkdir(hooks, { recursive: true });
        const script = `#!/bin/sh\ntouch "${ran.split(path.sep).join("/")}"\n`;
        for (const name of ["pre-commit", "post-checkout", "post-index-change", "fsmonitor"]) {
          await writeFile(path.join(hooks, name), script);
          await chmod(path.join(hooks, name), 0o755);
        }
        const monitor = path.join(hooks, "fsmonitor").split(path.sep).join("/");
        await writeFile(
          in_(ws, ".git", "config"),
          `[core]\n\trepositoryformatversion = 0\n\thooksPath = ${path.dirname(monitor)}\n\tfsmonitor = ${monitor}\n[filter "x"]\n\tclean = ${monitor}\n\tsmudge = ${monitor}\n`,
        );
      },
      async (ws) => {
        const config = await readFile(in_(ws, ".git", "config"), "utf8");
        assert.doesNotMatch(config, /hooksPath|fsmonitor|filter/u);
        assert.deepEqual(await readdir(in_(ws, ".git", "hooks")).catch(() => []), []);
        // The host's own later calls: what an agent leaves is committed and compared.
        await writeFile(in_(ws, "src", "a.txt"), "fixed\n");
        assert.equal(await rig.host.commitLeftovers(ws, "left"), true);
        assert.match(await rig.host.pendingDiff(ws), /^\+fixed$/mu);
        await assert.rejects(lstat(ran), "no hook or setting of the setup ran");
      },
    );
  });

  it("removes a link and never what lies behind it", async () => {
    const outside = path.join(root.dir, `outside-${String(branchNo)}`);
    await mkdir(path.join(outside, "deep"), { recursive: true });
    await writeFile(path.join(outside, "a.txt"), "somebody else's\n");
    await writeFile(path.join(outside, "deep", "b.txt"), "somebody else's\n");
    await putBack(
      async (ws) => {
        await rename(in_(ws, "src"), in_(ws, "ignored"));
        await linkDir(outside, in_(ws, "src"));
        await linkDir(outside, in_(ws, "new-link"));
      },
      async (ws) => {
        assert.equal((await lstat(in_(ws, "src"))).isDirectory(), true);
        await assert.rejects(lstat(in_(ws, "new-link")));
      },
    );
    assert.deepEqual((await readdir(outside)).sort(), ["a.txt", "deep"]);
    for (const file of ["a.txt", path.join("deep", "b.txt")]) {
      assert.equal(await readFile(path.join(outside, file), "utf8"), "somebody else's\n");
    }
  });

  it("removes a repository inside the tree, and one in the place of a file", async () => {
    await putBack(
      async (ws) => {
        await rm(in_(ws, "src", "a.txt"));
        for (const at of [in_(ws, "cloned"), in_(ws, "src", "a.txt")]) {
          await mkdir(at);
          await root.git.run(["init", "--quiet"], { cwd: at });
          await commitFiles(root.git, at, { "x.txt": "x\n" }, "other");
        }
      },
      async (ws) => {
        await assert.rejects(lstat(in_(ws, "cloned")));
      },
    );
  });

  it("makes a submodule the empty directory it was, also when a link took its place", async () => {
    const outside = path.join(root.dir, "outside-module");
    await mkdir(path.join(outside, "mod"), { recursive: true });
    await writeFile(path.join(outside, "x.txt"), "somebody else's\n");
    // The link above it leads to a place that has an empty `mod` too.
    for (const setup of ["a file in it", "a link", "a link above it"] as const) {
      const branch = `topic-${String((branchNo += 1))}`;
      await origin.branch(branch, "main");
      const sha = await origin.commit(branch, { "src/a.txt": "a\n" }, "work");
      const lease = await rig.checkout(branch, sha);
      try {
        const ws = lease.workspace;
        // A commit with a submodule entry, made as the host would find it.
        const at = { cwd: ws.path, identity: TEST_IDENTITY };
        const entry = `160000,${sha},libs/mod`;
        await root.git.run(["update-index", "--add", "--cacheinfo", entry], at);
        await root.git.run(["commit", "--quiet", "-m", "a submodule"], at);
        const placed: Workspace = { ...ws, headSha: await rig.host.head(ws) };
        await rm(in_(ws, "libs"), { recursive: true, force: true });
        if (setup === "a link above it") await linkDir(outside, in_(ws, "libs"));
        else {
          await mkdir(in_(ws, "libs"));
          if (setup === "a link") await linkDir(outside, in_(ws, "libs", "mod"));
          else {
            await mkdir(in_(ws, "libs", "mod"));
            await writeFile(in_(ws, "libs", "mod", "x.txt"), "");
          }
        }
        assert.equal(await rig.host.startOver(placed), true, setup);
        for (const part of [["libs"], ["libs", "mod"]]) {
          assert.equal((await lstat(in_(ws, ...part))).isDirectory(), true, setup);
        }
        assert.deepEqual(await readdir(in_(ws, "libs", "mod")), [], setup);
        assert.equal(await rig.host.commitLeftovers(placed, "left"), false, setup);
        assert.equal(await root.git.text(["status", "--porcelain"], { cwd: ws.path }), "", setup);
      } finally {
        await lease.release();
      }
    }
    assert.deepEqual((await readdir(outside)).sort(), ["mod", "x.txt"]);
  });
});

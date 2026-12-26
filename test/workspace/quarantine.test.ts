import assert from "node:assert/strict";
import {
  appendFile,
  copyFile,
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

import { readAgentHead, sealGitDir } from "../../src/workspace/agentRepo.js";
import type { Exec } from "../../src/workspace/exec.js";
import { GitRunner } from "../../src/workspace/git.js";
import { GitHost } from "../../src/workspace/hostGit.js";
import { importAgentCommit } from "../../src/workspace/quarantine.js";
import type { Workspace } from "../../src/workspace/types.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { commitFiles, makeOrigin, makeTempRoot } from "./support/harness.js";
import { TEST_FORMAT, TEST_IDENTITY } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig, TEST_POLICY } from "./support/rig.js";

const REFUSED = "workspace.commit.refused";

describe("taking over the commits of an agent", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  /** Another repository the host's account can read, with one commit. */
  let other: { readonly dir: string; readonly sha: string; readonly blob: string };
  let first: string;
  let head: string;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    rig = await makeHostRig(root, origin, "work");
    await origin.branch("topic", "main");
    first = await origin.commit("topic", { "src/a.txt": "one\n", "src/b.txt": "b\n" }, "one");
    head = await origin.commit("topic", { "src/a.txt": "two\n" }, "two");
    const dir = path.join(root.dir, "other");
    const format = `--object-format=${TEST_FORMAT}`;
    await root.git.run(["init", "--quiet", format, "--", dir], { cwd: root.dir });
    const sha = await commitFiles(root.git, dir, { "notes.txt": "elsewhere\n" }, "elsewhere");
    const blob = await root.git.text(["rev-parse", "HEAD:notes.txt"], { cwd: dir });
    other = { dir, sha, blob };
  });
  after(async () => {
    assert.deepEqual(await readdir(path.join(rig.workRoot, "jobs")), []);
    await root.dispose();
  });

  interface Agent {
    readonly ws: Workspace;
    /** The agent's own object store. */
    readonly objects: string;
    readonly git: (...args: string[]) => Promise<string>;
    readonly commit: (files: Record<string, string>) => Promise<string>;
    /** A commit of `tree` on the head with more parents; the branch is put on it. */
    readonly join: (tree: string, ...parents: string[]) => Promise<string>;
    /** Lets the agent's git, and only that, find the objects of the other repository. */
    readonly borrow: () => Promise<void>;
  }

  /** Runs `body` with a fresh checkout of the branch. */
  const asAgent = async (body: (agent: Agent) => Promise<void>): Promise<void> => {
    const lease = await rig.checkout("topic", head);
    try {
      const ws = lease.workspace;
      const objects = path.join(ws.path, ".git", "objects");
      const git = (...args: string[]): Promise<string> =>
        root.git.text(args, { cwd: ws.path, identity: TEST_IDENTITY });
      await body({
        ...{ ws, objects, git },
        commit: (files) => commitFiles(root.git, ws.path, files, "agent"),
        join: async (tree, ...parents) => {
          const onto = [head, ...parents].flatMap((sha) => ["-p", sha]);
          const sha = await git("commit-tree", "-m", "agent", ...onto, tree);
          await writeFile(path.join(ws.path, ".git", "refs", "heads", "topic"), `${sha}\n`);
          return sha;
        },
        borrow: () =>
          appendFile(
            path.join(objects, "info", "alternates"),
            `${path.join(other.dir, ".git", "objects").split(path.sep).join("/")}\n`,
          ),
      });
      // Whatever happened, the copy is gone.
      assert.deepEqual(await readdir(path.join(ws.hostDir, "tmp")), []);
    } finally {
      await lease.release();
    }
  };
  /** Why the last commit was refused; asked once per refusal. */
  const reason = (): unknown => {
    const [last, ...more] = rig.log.events.splice(0).filter(({ name }) => name === REFUSED);
    assert.deepEqual(more, []);
    return last?.fields["reason"];
  };
  const hostHas = (ws: Workspace, sha: string): Promise<boolean> =>
    root.git
      .run(["cat-file", "-e", sha], {
        cwd: ws.hostDir,
        gitDir: ws.gitDir,
        okExitCodes: [0, 1, 128],
      })
      .then(({ exitCode }) => exitCode === 0);
  /** The workspace after the host's store itself learned the other repository's objects. */
  const withMirror = async (ws: Workspace): Promise<Workspace> => {
    const info = path.join(ws.gitDir, "objects", "info");
    await mkdir(info, { recursive: true });
    const objects = path.join(other.dir, ".git", "objects").split(path.sep).join("/");
    await writeFile(path.join(info, "alternates"), `${objects}\n`);
    return { ...ws, gitDirSeal: await sealGitDir(ws.gitDir) };
  };

  it("takes a commit that uses old objects again, loose or packed", async () => {
    await asAgent(async ({ ws, git, commit }) => {
      // The old text of the file is an object of the history only.
      const sha = await commit({ "src/a.txt": "one\n", "src/new.txt": "new\n" });
      assert.equal(await rig.host.adopt(ws), sha);
      const second = await commit({ "src/new.txt": "newer\n" });
      await git("repack", "-a", "-d", "-l", "--quiet");
      assert.equal(await rig.host.adopt(ws), second);
      const check = { cwd: ws.hostDir, gitDir: ws.gitDir };
      await root.git.run(["fsck", "--strict", "--connectivity-only", second], check);
    });
    await asAgent(async ({ ws, git }) => {
      // Moved to another path, and the whole tree of an older commit.
      const sha = await commitTree(git, await git("rev-parse", `${first}^{tree}`));
      await writeFile(path.join(ws.path, ".git", "refs", "heads", "topic"), `${sha}\n`);
      assert.equal(await rig.host.adopt(ws), sha);
      const blob = await git("rev-parse", `${first}:src/a.txt`);
      await git("update-index", "--add", "--cacheinfo", `100644,${blob},moved.txt`);
      const moved = await commitTree(git, await git("write-tree"));
      await writeFile(path.join(ws.path, ".git", "refs", "heads", "topic"), `${moved}\n`);
      assert.equal(await rig.host.adopt(ws), moved);
    });
  });
  const commitTree = (git: Agent["git"], tree: string): Promise<string> =>
    git("commit-tree", "-m", "agent", "-p", head, tree);

  it("lets an agent go back to the head it was given", async () => {
    await asAgent(async ({ ws, git, commit }) => {
      await writeFile(path.join(ws.path, "src", "b.txt"), "rewritten\n");
      await git("commit", "--quiet", "--all", "--amend", "-m", "agent");
      assert.equal(await rig.host.adopt(ws), await git("rev-parse", "HEAD"));
      await git("reset", "--hard", "--quiet", head);
      assert.equal(await rig.host.adopt(ws), head);
      await git("reset", "--hard", "--quiet", first);
      assert.equal(await rig.host.adopt(ws), first);
      const sha = await commit({ "src/a.txt": "two\n" });
      assert.equal(await rig.host.adopt(ws), sha);
    });
  });

  it("takes no object that only another repository holds", async () => {
    await asAgent(async ({ ws, git, join, borrow }) => {
      await borrow();
      await join(await git("rev-parse", "HEAD^{tree}"), other.sha);
      assert.equal(await rig.host.adopt(ws), null);
      assert.equal(reason(), "unreadable");
      assert.equal(await hostHas(ws, other.sha), false);
    });
    await asAgent(async ({ ws, git, join, borrow }) => {
      await borrow();
      await git("update-index", "--add", "--cacheinfo", `100644,${other.blob},notes.txt`);
      await join(await git("write-tree"));
      assert.equal(await rig.host.adopt(ws), null);
      assert.equal(reason(), "unreadable");
      assert.equal(await hostHas(ws, other.blob), false);
    });
  });

  it("takes no object the host has for another reason", async () => {
    await asAgent(async ({ ws, git, join, borrow }) => {
      const known = await withMirror(ws);
      assert.equal(await hostHas(ws, other.sha), true);
      await borrow();
      const tree = await git("rev-parse", "HEAD^{tree}");
      await join(tree, other.sha);
      assert.equal(await rig.host.adopt(known), null);
      assert.equal(reason(), "foreign-object");

      await git("update-index", "--add", "--cacheinfo", `100644,${other.blob},notes.txt`);
      await join(await git("write-tree"));
      assert.equal(await rig.host.adopt(known), null);
      assert.equal(reason(), "foreign-object");

      await writeFile(path.join(ws.path, ".git", "refs", "heads", "topic"), `${other.sha}\n`);
      assert.equal(await rig.host.adopt(known), null);
      assert.equal(reason(), "foreign-object");
      // The mirror alone does not stand in the way of the agent's own work.
      const own = await join(tree);
      assert.equal(await rig.host.adopt(known), own);
    });
  });

  it("reads nothing through a link", async () => {
    const elsewhere = path.join(root.dir, "elsewhere");
    const moveAndLink = async (place: string): Promise<void> => {
      await rm(elsewhere, { recursive: true, force: true });
      await rename(place, elsewhere);
      await symlink(elsewhere, place, "junction");
    };
    await asAgent(async ({ ws, objects, commit }) => {
      const sha = await commit({ "src/new.txt": "new\n" });
      await moveAndLink(path.join(objects, sha.slice(0, 2)));
      assert.equal(await rig.host.adopt(ws), null);
      assert.equal(reason(), "not-plain");
    });
    await asAgent(async ({ ws, objects, git, commit }) => {
      await commit({ "src/new.txt": "new\n" });
      await git("repack", "-a", "-d", "-l", "--quiet");
      await moveAndLink(path.join(objects, "pack"));
      assert.equal(await rig.host.adopt(ws), null);
      assert.equal(reason(), "not-plain");
    });
    await asAgent(async ({ ws, objects, commit }) => {
      await commit({ "src/new.txt": "new\n" });
      await moveAndLink(objects);
      assert.equal(await rig.host.adopt(ws), null);
      assert.equal(reason(), "not-plain");
    });
    await asAgent(async ({ ws, commit }) => {
      const sha = await commit({ "src/new.txt": "new\n" });
      assert.equal((await readAgentHead(ws.path)).sha, sha);
      await moveAndLink(path.join(ws.path, ".git", "refs"));
      assert.equal((await readAgentHead(ws.path)).sha, null);
      assert.equal(await rig.host.adopt(ws), null);
    });
    await asAgent(async ({ ws, commit }) => {
      await commit({ "src/new.txt": "new\n" });
      await moveAndLink(path.join(ws.path, ".git"));
      assert.deepEqual(await readAgentHead(ws.path), { branch: null, sha: null });
    });
    await rm(elsewhere, { recursive: true, force: true });
  });

  it("takes no object under a name that is not its own", async () => {
    await asAgent(async ({ ws, objects, git, commit }) => {
      await commit({ "src/new.txt": "new\n", "src/more.txt": "more\n" });
      const fileOf = async (file: string): Promise<string> => {
        const id = await git("rev-parse", `HEAD:${file}`);
        return path.join(objects, id.slice(0, 2), id.slice(2));
      };
      const target = await fileOf("src/new.txt");
      await rm(target, { force: true });
      await copyFile(await fileOf("src/more.txt"), target);
      assert.equal(await rig.host.adopt(ws), null);
      assert.equal(reason(), "unreadable");
    });
  });

  it("stops at a limit on files and bytes, and takes nothing but a commit", async () => {
    await asAgent(async ({ ws, git, commit }) => {
      const sha = await commit({ "src/new.txt": "new\n" });
      const input = {
        agentDir: path.dirname(ws.path),
        repoName: path.basename(ws.path),
        tempDir: path.join(ws.hostDir, "tmp"),
        host: { cwd: ws.hostDir, gitDir: ws.gitDir },
        vouched: [head] as const,
      };
      const limits = { maxFiles: 100, maxBytes: 100_000, listMs: 60_000, listBytes: 100_000 };
      const take = (more: object) =>
        importAgentCommit(root.git, { ...input, sha, limits, ...more });
      assert.equal(await take({ limits: { ...limits, maxFiles: 2 } }), "limit");
      assert.equal(await take({ limits: { ...limits, maxBytes: 100 } }), "limit");
      assert.equal(await take({ sha: await git("rev-parse", "HEAD^{tree}") }), "unreadable");
      // An object that is not the agent's is looked for in the history, within limits of its own.
      const moved = await git("rev-parse", `${first}:src/a.txt`);
      await git("update-index", "--add", "--cacheinfo", `100644,${moved},moved.txt`);
      const old = await commitTree(git, await git("write-tree"));
      assert.equal(await take({ sha: old, limits: { ...limits, listBytes: 200 } }), "limit");
      assert.equal(await take({ sha: old, limits: { ...limits, listMs: 1 } }), "limit");
      // A job stopped during that look is stopped, and its commit is not one that was refused.
      const stop = new AbortController();
      const exec: Exec = {
        run: (spec) => {
          if (spec.args.includes("rev-list")) stop.abort(new Error("the job was stopped"));
          return root.exec.run(spec);
        },
      };
      const stopped = importAgentCommit(new GitRunner({ exec, hostEnv: process.env }), {
        ...{ ...input, sha: old, limits },
        host: { ...input.host, signal: stop.signal },
      });
      await assert.rejects(stopped, /the job was stopped/u);
      assert.equal(await take({ sha: old }), null);
      assert.equal(await take({}), null);
    });
  });

  it("looks a second time when an object could not be read", async () => {
    await asAgent(async ({ ws, objects, git, commit }) => {
      const sha = await commit({ "src/new.txt": "new\n" });
      const id = await git("rev-parse", "HEAD:src/new.txt");
      const file = path.join(objects, id.slice(0, 2), id.slice(2));
      const whole = await readFile(file);
      const put = async (content: Buffer | string): Promise<void> => {
        await rm(file, { force: true });
        await writeFile(file, content);
      };
      let looks = 0;
      let repairs = false;
      const exec: Exec = {
        run: async (spec) => {
          const result = await root.exec.run(spec);
          if (spec.env["GIT_ALTERNATE_OBJECT_DIRECTORIES"] !== undefined) {
            looks += 1;
            if (repairs) await put(whole);
          }
          return result;
        },
      };
      const host = new GitHost({
        ...{ git: new GitRunner({ exec, hostEnv: process.env }), log: rig.log },
        ...{ identity: TEST_IDENTITY, lockfiles: [], pushPolicy: TEST_POLICY },
      });
      await put("x");
      assert.equal(await host.adopt(ws), null);
      assert.equal(looks, 2);
      assert.equal(reason(), "unreadable");
      repairs = true;
      assert.equal(await host.adopt(ws), sha);
      assert.equal(looks, 4);
    });
  });
});

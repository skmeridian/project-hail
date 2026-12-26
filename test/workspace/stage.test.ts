import assert from "node:assert/strict";
import { chmod, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import type { Exec, ExecResult, ExecSpec } from "../../src/workspace/exec.js";
import { NodeExec } from "../../src/workspace/exec.js";
import { GitRunner } from "../../src/workspace/git.js";
import type { StageTarget } from "../../src/workspace/stage.js";
import {
  countNewlyIgnored,
  matchesIndex,
  parseDiffFiles,
  stageTree,
} from "../../src/workspace/stage.js";
import { countMovedSubmodules } from "../../src/workspace/submodules.js";
import type { TempRoot } from "./support/harness.js";
import { commitFiles, makeTempRoot } from "./support/harness.js";

const windows = process.platform === "win32";

/** Lets the first commands that have the given argument fail, as when a file is held. */
class FailFirst implements Exec {
  private readonly inner = new NodeExec();
  calls = 0;
  constructor(
    private readonly arg: string,
    private readonly times: number,
  ) {}
  run(spec: ExecSpec): Promise<ExecResult> {
    if (!spec.args.includes(this.arg)) return this.inner.run(spec);
    this.calls += 1;
    if (this.calls > this.times) return this.inner.run(spec);
    return Promise.resolve({
      ...{ exitCode: 128, stdout: Buffer.alloc(0), stderr: Buffer.from("fatal: cannot read") },
      ...{ timedOut: false, aborted: false, truncated: false },
    });
  }
}

/** Runs something right before the first command that has all the given arguments. */
class ActBefore implements Exec {
  private readonly inner = new NodeExec();
  private done = false;
  constructor(
    private readonly args: readonly string[],
    private readonly act: () => Promise<void>,
  ) {}
  async run(spec: ExecSpec): Promise<ExecResult> {
    if (!this.done && this.args.every((arg) => spec.args.includes(arg))) {
      this.done = true;
      await this.act();
    }
    return this.inner.run(spec);
  }
}

describe("parseDiffFiles", () => {
  it("sorts changes into files to read, files gone and repositories", () => {
    const entry = (modes: string, status: string, file: string): string =>
      `:${modes} ${"a".repeat(40)} ${"0".repeat(40)} ${status}\0${file}\0`;
    const text = [
      entry("100644 100755", "M", "changed\nname"),
      entry("100644 120000", "T", "a link now"),
      entry("100644 000000", "D", "gone"),
      entry("100644 160000", "T", "a repository now"),
    ].join("");
    assert.deepEqual(parseDiffFiles(text), {
      present: ["changed\nname", "a link now"],
      gone: ["gone", "a repository now"],
      nested: 1,
    });
    assert.throws(() => parseDiffFiles(":100644 100644 a b M\0"), /no path/u);
  });
});

describe("stageTree", () => {
  let root: TempRoot;
  let repo: string;
  let target: StageTarget;
  let commit: string;
  let no = 0;

  const at = (): { cwd: string } => ({ cwd: repo });
  const write = async (name: string, text: string): Promise<void> => {
    const file = path.join(repo, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text, "utf8");
  };
  /** The staged files: path to mode and content. */
  const staged = async (tree: string): Promise<Record<string, string>> => {
    const listed = await root.git.run(["ls-tree", "-r", "-z", tree], at());
    const files: Record<string, string> = {};
    for (const line of listed.stdout.split("\0").filter((entry) => entry !== "")) {
      const [meta = "", name = ""] = line.split("\t");
      const [mode = "", type = "", object = ""] = meta.split(" ");
      const text = type === "blob" ? await root.git.run(["cat-file", "blob", object], at()) : null;
      files[name] = `${mode} ${text?.stdout ?? type}`;
    }
    return files;
  };
  const nested = async (dir: string): Promise<void> => {
    await mkdir(dir, { recursive: true });
    await root.git.run(["init", "--quiet", "--initial-branch=main"], { cwd: dir });
    await commitFiles(root.git, dir, { "inner.txt": "inner\n" }, "inner");
  };

  before(async () => {
    root = await makeTempRoot();
  });
  after(async () => {
    await root.dispose();
  });
  beforeEach(async () => {
    repo = path.join(root.dir, `repo-${String((no += 1))}`);
    await mkdir(repo);
    await root.git.run(["init", "--quiet", "--initial-branch=main"], at());
    commit = await commitFiles(
      root.git,
      repo,
      { "a.txt": "a\n", "dir/b.txt": "b\n", "c.txt": "c\n", ".gitignore": "/build/\n" },
      "start",
    );
    target = { cwd: root.dir, gitDir: path.join(repo, ".git"), workTree: repo };
  });

  it("stages changed, new and removed files, and says when there is nothing", async () => {
    assert.equal(await matchesIndex(root.git, target), true);
    const same = await stageTree(root.git, target);
    assert.equal(same.before, same.after);
    await write("a.txt", "A\n");
    await write("new/deep.txt", "new\n");
    await write("build/out.txt", "ignored\n");
    await rm(path.join(repo, "c.txt"));
    assert.equal(await matchesIndex(root.git, target), false);
    const { after: tree, nested: left } = await stageTree(root.git, target);
    assert.equal(left, 0);
    assert.deepEqual(await staged(tree), {
      ".gitignore": "100644 /build/\n",
      "a.txt": "100644 A\n",
      "dir/b.txt": "100644 b\n",
      "new/deep.txt": "100644 new\n",
    });
    assert.equal(await matchesIndex(root.git, target), true);
  });

  it("takes every name as a name", async () => {
    const names = ["--all", "-n", "[ab].txt", " spaced ", "é.txt", "#x", "!y"];
    if (!windows) names.push("two\nlines", ":(glob)**", '"quoted"', "back\\slash", "tab\there");
    for (const name of windows ? names.filter((entry) => entry !== " spaced ") : names) {
      await write(name, `${name}\n`);
    }
    const { after: tree } = await stageTree(root.git, target);
    const files = await staged(tree);
    for (const name of names) {
      if (windows && name === " spaced ") continue;
      if (name.includes("\t")) continue; // The reader above splits on it; the count covers it.
      assert.equal(files[name], `100644 ${name}\n`);
    }
    assert.equal(await matchesIndex(root.git, target), true);
  });

  it("follows a file that became a directory, and the reverse", async () => {
    await rm(path.join(repo, "a.txt"));
    await write("a.txt/inside.txt", "inside\n");
    await rm(path.join(repo, "dir"), { recursive: true });
    await write("dir", "a file\n");
    const { after: tree } = await stageTree(root.git, target);
    const files = await staged(tree);
    assert.equal(files["a.txt/inside.txt"], "100644 inside\n");
    assert.equal(files["dir"], "100644 a file\n");
    assert.equal(files["dir/b.txt"], undefined);
  });

  it("stages a link as a link and nothing behind it", { skip: windows }, async () => {
    const outside = path.join(root.dir, `outside-${String(no)}`);
    await mkdir(outside);
    await writeFile(path.join(outside, "b.txt"), "outside\n", "utf8");
    await rm(path.join(repo, "a.txt"));
    await symlink(path.join(outside, "b.txt"), path.join(repo, "a.txt"));
    await rm(path.join(repo, "dir"), { recursive: true });
    await symlink(outside, path.join(repo, "dir"));
    const { after: tree } = await stageTree(root.git, target);
    const files = await staged(tree);
    assert.equal(files["a.txt"], `120000 ${path.join(outside, "b.txt")}`);
    assert.equal(files["dir"], `120000 ${outside}`);
    assert.equal(JSON.stringify(files).includes("outside\\n"), false);
  });

  it("records the executable bit where there is one", async () => {
    await chmod(path.join(repo, "a.txt"), 0o755);
    await root.git.run(["update-index", "--chmod=+x", "c.txt"], at());
    await write("c.txt", "changed\n");
    if (!windows) await chmod(path.join(repo, "c.txt"), 0o755);
    if (windows) await root.git.run(["config", "core.filemode", "false"], at());
    const { after: tree } = await stageTree(root.git, target);
    const files = await staged(tree);
    assert.equal(files["a.txt"], windows ? "100644 a\n" : "100755 a\n");
    assert.equal(files["c.txt"], "100755 changed\n");
  });

  it("runs no filter the attributes name, and does follow their line endings", async () => {
    await write(".gitattributes", "*.big filter=lfs diff=lfs merge=lfs -text\n*.txt text\n");
    await write("file.big", "raw\r\n");
    await write("lines.txt", "one\r\ntwo\r\n");
    const files = await staged((await stageTree(root.git, target)).after);
    assert.equal(files["file.big"], "100644 raw\r\n");
    assert.equal(files["lines.txt"], "100644 one\ntwo\n");
  });

  it("leaves other repositories out and a submodule entry as it was", async () => {
    await nested(path.join(repo, "planted"));
    await nested(path.join(repo, "sub"));
    await root.git.run(
      ["update-index", "--add", "--cacheinfo", `160000,${"c".repeat(40)},sub`],
      at(),
    );
    // Another one took the place of a file.
    await rm(path.join(repo, "a.txt"));
    await rename(path.join(repo, "planted"), path.join(repo, "a.txt"));
    await nested(path.join(repo, "planted"));
    assert.equal(await matchesIndex(root.git, target), false);
    const { after: tree, nested: left } = await stageTree(root.git, target);
    assert.equal(left, 2);
    const listed = await root.git.text(["ls-tree", "-r", tree], at());
    assert.match(listed, /^160000 commit c{40}\tsub$/mu);
    assert.doesNotMatch(listed, /planted|a\.txt/u);
  });

  it("copes with a file that is gone by the time it is staged", async () => {
    await write("a.txt", "changed\n");
    await write("late.txt", "late\n");
    const act = async (): Promise<void> => {
      await rm(path.join(repo, "a.txt"));
      await rm(path.join(repo, "late.txt"));
    };
    const git = new GitRunner({ exec: new ActBefore(["--add"], act), hostEnv: process.env });
    const files = await staged((await stageTree(git, target)).after);
    assert.deepEqual(Object.keys(files).sort(), [".gitignore", "c.txt", "dir/b.txt"]);
  });

  it("throws when a repository takes a file's place while files are staged", async () => {
    await write("late.txt", "late\n");
    const act = async (): Promise<void> => {
      await rm(path.join(repo, "late.txt"));
      await nested(path.join(repo, "late.txt"));
    };
    const git = new GitRunner({ exec: new ActBefore(["--add"], act), hostEnv: process.env });
    await assert.rejects(stageTree(git, target), /repository took the place/u);
  });

  it("counts what only a new ignore rule hides", async () => {
    await write("build/out.txt", "hidden by a rule the commit has\n");
    assert.equal(await countNewlyIgnored(root.git, target, commit), 0);
    await write(".gitignore", "/build/\n*.log\n/cache/\n");
    await write("dir/.gitignore", "b2.txt\n");
    for (const name of ["one.log", "dir/two.log", "dir/b2.txt", "cache/1", "cache/2"]) {
      await write(name, "hidden\n");
    }
    // Three files, and a whole directory that counts once.
    assert.equal(await countNewlyIgnored(root.git, target, commit), 4);
  });

  it("tries again while a file is held, and then says that it can pass", async () => {
    await write("a.txt", "changed\n");
    const short = new FailFirst("--add", 2);
    const git = new GitRunner({ exec: short, hostEnv: process.env });
    const files = await staged((await stageTree(git, target)).after);
    assert.equal(files["a.txt"], "100644 changed\n");
    assert.equal(short.calls, 3);

    await write("a.txt", "changed again\n");
    const long = new GitRunner({ exec: new FailFirst("--add", 100), hostEnv: process.env });
    await assert.rejects(stageTree(long, target), { name: "TransientError" });
  });

  it("counts the submodules that are at another commit", async () => {
    const heads: Record<string, string> = {
      same: "a".repeat(40),
      moved: "b".repeat(40),
      pointer: "c".repeat(40),
      outside: "d".repeat(40),
      absent: "e".repeat(40),
    };
    for (const [name, sha] of Object.entries(heads)) {
      await mkdir(path.join(repo, name));
      const entry = `160000,${sha},${name}`;
      await root.git.run(["update-index", "--add", "--cacheinfo", entry], at());
    }
    await write("same/.git/HEAD", `${heads["same"] ?? ""}\n`);
    await write("moved/.git/HEAD", "ref: refs/heads/main\n");
    await write("moved/.git/refs/heads/main", `${"f".repeat(40)}\n`);
    await write(".git/modules/pointer/HEAD", `${heads["pointer"] ?? ""}\n`);
    await write("pointer/.git", "gitdir: ../.git/modules/pointer\n");
    // Not followed, so it cannot be told.
    await write("outside/.git", "gitdir: ../../elsewhere\n");
    const count = (): Promise<number> => countMovedSubmodules(root.git, target, repo);
    assert.equal(await count(), 2);
    await write(".git/modules/pointer/HEAD", `${"f".repeat(40)}\n`);
    assert.equal(await count(), 3);
  });
});

import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { MemoryLogger } from "../fakes/logger.js";
import { sealGitDir } from "../../src/workspace/agentRepo.js";
import type { Exec, ExecResult, ExecSpec } from "../../src/workspace/exec.js";
import { buildGitEnv, GitError, GitRunner, splitOutput } from "../../src/workspace/git.js";
import { GitHost, listedFileMode } from "../../src/workspace/hostGit.js";
import type { PushPolicy, Workspace } from "../../src/workspace/types.js";
import { TEST_IDENTITY } from "./support/harness.js";

// Invented values. Deliberately not shaped like any real credential format.
const PASSWORD = "invented-pass-phrase";
const AUTH = {
  url: "https://git.example.com/octo-org/widgets.git",
  credentials: { username: "hail-bot", password: PASSWORD },
};

class ScriptedExec implements Exec {
  readonly calls: ExecSpec[] = [];
  constructor(private readonly result: Partial<ExecResult>) {}
  run(spec: ExecSpec): Promise<ExecResult> {
    this.calls.push(spec);
    return Promise.resolve({
      exitCode: 0,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(0),
      timedOut: false,
      aborted: false,
      truncated: false,
      ...this.result,
    });
  }
}

describe("buildGitEnv", () => {
  it("inherits only allowlisted variables, whatever their case", () => {
    const bin = path.resolve("/bin");
    const env = buildGitEnv(
      {
        Path: ["", ".", "bin", bin].join(path.delimiter),
        GIT_EXEC_PATH: "libexec",
        HOME: "/home/hail",
        WIDGETS_API_KEY: "x",
        GIT_SSH_COMMAND: "evil",
      },
      {},
    );
    // An entry that would be read relative to the working directory is left out.
    assert.equal(env["Path"], bin);
    assert.equal(env["GIT_EXEC_PATH"], undefined);
    assert.equal(env["HOME"], "/home/hail");
    assert.equal(env["WIDGETS_API_KEY"], undefined);
    assert.equal(env["GIT_SSH_COMMAND"], undefined);
    assert.equal(env["GIT_TERMINAL_PROMPT"], "0");
    assert.equal(env["GIT_CONFIG_NOSYSTEM"], "1");
    assert.equal(env["GIT_CONFIG_GLOBAL"], "/dev/null");
    // History is what the objects say: replacement refs and grafts are off.
    assert.equal(env["GIT_NO_REPLACE_OBJECTS"], "1");
    assert.equal(env["GIT_GRAFT_FILE"], "/dev/null");
    assert.equal(env["GIT_CONFIG_COUNT"], undefined);
  });

  it("sends credentials as a header scoped to the remote's origin", () => {
    const env = buildGitEnv({}, { auth: AUTH });
    assert.equal(env["GIT_CONFIG_COUNT"], "1");
    assert.equal(env["GIT_CONFIG_KEY_0"], "http.https://git.example.com/.extraheader");
    const expected = Buffer.from(`hail-bot:${PASSWORD}`).toString("base64");
    assert.equal(env["GIT_CONFIG_VALUE_0"], `Authorization: Basic ${expected}`);
  });

  it("sends no header without credentials or for a remote that is not HTTP", () => {
    assert.equal(buildGitEnv({}, { auth: { url: AUTH.url } })["GIT_CONFIG_COUNT"], undefined);
    const local = { ...AUTH, url: "/srv/git/widgets.git" };
    assert.equal(buildGitEnv({}, { auth: local })["GIT_CONFIG_COUNT"], undefined);
  });

  it("refuses a remote URL that carries credentials", () => {
    const withUser = { ...AUTH, url: "https://alice:pw@git.example.com/octo-org/widgets.git" };
    assert.throws(() => buildGitEnv({}, { auth: withUser }), TypeError);
  });
});

describe("GitRunner", () => {
  it("switches off what a repository could add to a call, and local paths for a remote with a URL", async () => {
    const exec = new ScriptedExec({});
    const git = new GitRunner({ exec, hostEnv: {} });
    const settingsFor = async (url: string): Promise<Set<string>> => {
      await git.run(["fetch", "--", url], { cwd: ".", auth: { url }, transfer: true });
      const args = exec.calls.at(-1)?.args ?? [];
      assert.deepEqual(args.slice(-4), ["fetch", "--recurse-submodules=no", "--", url]);
      return new Set(args.filter((_, at) => args[at - 1] === "-c"));
    };
    const remote = await settingsFor(AUTH.url);
    for (const setting of [
      ...[
        "core.fsmonitor=false",
        "core.untrackedCache=false",
        "submodule.recurse=false",
        "merge.renormalize=false",
      ],
      ...["fetch.recurseSubmodules=false", "push.recurseSubmodules=no"],
      "protocol.file.allow=never",
      "http.followRedirects=false",
    ]) {
      assert.ok(remote.has(setting), setting);
    }
    for (const url of [path.resolve("mirror.git"), "file:///srv/git/widgets.git"]) {
      assert.ok((await settingsFor(url)).has("protocol.file.allow=user"), url);
    }
  });

  it("refuses to start a command that must not have a working tree", async () => {
    const exec = new ScriptedExec({});
    const git = new GitRunner({ exec, hostEnv: {} });
    const tree = { cwd: ".", gitDir: "git", workTree: "tree" };
    await assert.rejects(git.run(["add", "--all"], tree), TypeError);
    await assert.rejects(git.run(["checkout", "main"], { ...tree, transfer: true }), TypeError);
    assert.equal(exec.calls.length, 0);
    await git.run(["add", "--all"], { ...tree, hostWorkTree: true });
    assert.equal(exec.calls.length, 1);
  });

  it("never places a credential in the arguments", async () => {
    const exec = new ScriptedExec({});
    const git = new GitRunner({ exec, hostEnv: {} });
    await git.run(["fetch", "origin"], { cwd: ".", auth: AUTH, transfer: true });
    const call = exec.calls[0];
    assert.ok(call !== undefined);
    const encoded = Buffer.from(`hail-bot:${PASSWORD}`).toString("base64");
    for (const arg of call.args) {
      assert.equal(arg.includes(PASSWORD), false);
      assert.equal(arg.includes(encoded), false);
    }
    assert.ok(call.args.includes("credential.helper="));
    assert.ok(call.args.includes("core.hooksPath=/dev/null"));
  });

  it("redacts the credential from a failure, in both spellings", async () => {
    const encoded = Buffer.from(`hail-bot:${PASSWORD}`).toString("base64");
    const exec = new ScriptedExec({
      exitCode: 128,
      stderr: Buffer.from(`fatal: bad header ${encoded} for ${PASSWORD}\n`),
    });
    const git = new GitRunner({ exec, hostEnv: {} });
    await assert.rejects(
      git.run(["fetch", "origin", "some-branch"], { cwd: ".", auth: AUTH, transfer: true }),
      (error: unknown) => {
        assert.ok(error instanceof GitError);
        assert.equal(error.stderr.includes(PASSWORD), false);
        assert.equal(error.stderr.includes(encoded), false);
        // The message names the subcommand only: arguments are untrusted.
        assert.equal(error.message, "git fetch exited with 128");
        assert.equal(error.retryClass, "transient");
        return true;
      },
    );
  });

  it("treats a refused redirect as fatal and keeps neither address", async () => {
    const next = "http://127.0.0.1/new.git/info/refs?service=git-upload-pack";
    const exec = new ScriptedExec({
      exitCode: 128,
      stderr: Buffer.from(
        `error: RPC failed; HTTP 301 curl 22 The requested URL returned error: 301\nredirect: ${next}\n`,
      ),
    });
    const git = new GitRunner({ exec, hostEnv: {} });
    await assert.rejects(
      git.run(["fetch", "origin"], { cwd: ".", transfer: true }),
      (error: unknown) => {
        assert.ok(error instanceof GitError);
        assert.equal(error.retryClass, "fatal");
        assert.match(error.message, /address of the repository has changed/u);
        assert.match(error.message, /http\.followRedirects/u);
        assert.equal(error.message.includes(next), false);
        assert.equal(error.message.includes("new.git"), false);
        assert.equal(error.stderr.includes(next), false);
        assert.equal(error.stderr.includes("new.git"), false);
        return true;
      },
    );
    const missing = new GitRunner({
      exec: new ScriptedExec({
        exitCode: 128,
        stderr: Buffer.from("The requested URL returned error: 404\n"),
      }),
      hostEnv: {},
    });
    await assert.rejects(missing.run(["fetch", "origin"], { cwd: ".", transfer: true }), {
      message: "git fetch exited with 128",
      retryClass: "transient",
    });
  });

  it("classifies a local failure as fatal and a timeout as transient", async () => {
    const failing = new GitRunner({ exec: new ScriptedExec({ exitCode: 1 }), hostEnv: {} });
    await assert.rejects(failing.run(["status"], { cwd: "." }), { retryClass: "fatal" });
    const slow = new GitRunner({
      exec: new ScriptedExec({ exitCode: null, timedOut: true }),
      hostEnv: {},
    });
    await assert.rejects(slow.run(["status"], { cwd: "." }), { retryClass: "transient" });
    const missing = new GitRunner({
      exec: new ScriptedExec({ exitCode: null, launchError: "spawn git ENOENT" }),
      hostEnv: {},
    });
    await assert.rejects(missing.run(["fetch"], { cwd: ".", transfer: true }), {
      retryClass: "fatal",
    });
  });

  it("answers yes or no from exit codes 0 and 1 and fails on anything else", async () => {
    const yes = new GitRunner({ exec: new ScriptedExec({ exitCode: 0 }), hostEnv: {} });
    const no = new GitRunner({ exec: new ScriptedExec({ exitCode: 1 }), hostEnv: {} });
    const broken = new GitRunner({ exec: new ScriptedExec({ exitCode: 128 }), hostEnv: {} });
    assert.equal(await yes.test(["merge-base", "--is-ancestor", "a", "b"], { cwd: "." }), true);
    assert.equal(await no.test(["merge-base", "--is-ancestor", "a", "b"], { cwd: "." }), false);
    await assert.rejects(broken.test(["merge-base", "--is-ancestor", "a", "b"], { cwd: "." }));
  });

  it("throws the signal's reason when the run was aborted", async () => {
    const git = new GitRunner({
      exec: new ScriptedExec({ exitCode: null, aborted: true }),
      hostEnv: {},
    });
    const controller = new AbortController();
    const reason = new Error("shutting down");
    controller.abort(reason);
    await assert.rejects(git.run(["status"], { cwd: ".", signal: controller.signal }), reason);
  });
});

describe("splitOutput", () => {
  it("accepts LF and CRLF line endings", () => {
    assert.deepEqual(splitOutput("a\r\nb\nc\r\n", "line"), ["a", "b", "c"]);
    assert.deepEqual(splitOutput("a b\0c\0", "nul"), ["a b", "c"]);
  });
});

describe("listedFileMode", () => {
  const listed =
    [
      "100644 blob aaa\tvendor/header.js",
      "120000 blob bbb\tvendor/link.js",
      "040000 tree ccc\tvendor",
    ].join("\0") + "\0";

  it("reads the entry's own mode and does not follow a symlink", () => {
    assert.equal(listedFileMode(listed, "vendor/header.js"), "100644");
    assert.equal(listedFileMode(listed, "vendor/link.js"), "120000");
    assert.equal(listedFileMode(listed, "vendor"), "040000");
    assert.equal(listedFileMode(listed, "vendor/missing.js"), null);
  });
});

describe("fileMode", () => {
  const sha = "a".repeat(40);
  const policy: PushPolicy = {
    protectedPaths: [],
    testPaths: [],
    harnessPaths: [],
    lockfiles: [],
    maxFiles: 1,
    maxFileBytes: 1,
    maxChangedLines: 1,
  };

  class SequencedExec implements Exec {
    readonly calls: ExecSpec[] = [];
    private index = 0;
    constructor(private readonly results: readonly Partial<ExecResult>[]) {}
    run(spec: ExecSpec): Promise<ExecResult> {
      this.calls.push(spec);
      const result = this.results[this.index] ?? {};
      this.index += 1;
      return Promise.resolve({
        exitCode: 0,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        timedOut: false,
        aborted: false,
        truncated: false,
        ...result,
      });
    }
  }

  async function workspace(): Promise<{ readonly dir: string; readonly workspace: Workspace }> {
    const dir = await mkdtemp(path.join(tmpdir(), "hail-file-mode-"));
    const gitDir = path.join(dir, "git");
    const hostDir = path.join(dir, "host");
    await mkdir(gitDir);
    await mkdir(hostDir);
    return {
      dir,
      workspace: { gitDir, gitDirSeal: await sealGitDir(gitDir), hostDir } as Workspace,
    };
  }

  function hostFor(exec: Exec): GitHost {
    return new GitHost({
      git: new GitRunner({ exec, hostEnv: {} }),
      log: new MemoryLogger(),
      identity: TEST_IDENTITY,
      lockfiles: [],
      pushPolicy: policy,
    });
  }

  it("throws when the commit cannot be read", async () => {
    const made = await workspace();
    try {
      const exec = new SequencedExec([{ exitCode: 128, stderr: Buffer.from("fatal\n") }]);
      await assert.rejects(
        hostFor(exec).fileMode(made.workspace, sha, "src/widget.ts"),
        (error: unknown) => error instanceof GitError && error.exitCode === 128,
      );
    } finally {
      await rm(made.dir, { recursive: true, force: true });
    }
  });

  it("returns null when the name is not a commit, without listing the tree", async () => {
    const made = await workspace();
    try {
      const exec = new SequencedExec([{ exitCode: 1 }]);
      assert.equal(await hostFor(exec).fileMode(made.workspace, sha, "src/widget.ts"), null);
      assert.equal(exec.calls.length, 1);
      assert.equal(exec.calls[0]?.args.includes("ls-tree"), false);
    } finally {
      await rm(made.dir, { recursive: true, force: true });
    }
  });

  it("returns null when the file is absent and the mode when it is a blob", async () => {
    const made = await workspace();
    try {
      const missing = new SequencedExec([
        { exitCode: 0, stdout: Buffer.from(`${sha}\n`) },
        { exitCode: 0, stdout: Buffer.alloc(0) },
      ]);
      assert.equal(await hostFor(missing).fileMode(made.workspace, sha, "src/widget.ts"), null);
      const listed = `100644 blob ${sha}\tsrc/widget.ts\0`;
      const present = new SequencedExec([
        { exitCode: 0, stdout: Buffer.from(`${sha}\n`) },
        { exitCode: 0, stdout: Buffer.from(listed) },
      ]);
      assert.equal(await hostFor(present).fileMode(made.workspace, sha, "src/widget.ts"), "100644");
    } finally {
      await rm(made.dir, { recursive: true, force: true });
    }
  });
});

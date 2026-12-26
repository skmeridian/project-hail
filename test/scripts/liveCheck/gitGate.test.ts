import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { GateRefusedError } from "../../../scripts/live-check/fetchGate.js";
import { createGitGate, gitRefusal } from "../../../scripts/live-check/gitGate.js";
import type { GitScope } from "../../../scripts/live-check/gitGate.js";
import { GitRunner } from "../../../src/workspace/git.js";
import type { GitRunOptions } from "../../../src/workspace/git.js";
import type { Exec, ExecResult, ExecSpec } from "../../../src/workspace/exec.js";

const FOLDER = path.resolve("run-folder");
const URL_ = "https://github.com/octo-org/widgets-testbed.git";
const ID = "a".repeat(40);
const OWN = "refs/heads/live-check/r1/head";
const PUSH = ["push", "--no-verify", "--atomic", "--", URL_];
const FETCH = ["fetch", "--no-tags", "--force", "--"];
const DONE: ExecResult = {
  ...{ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) },
  ...{ timedOut: false, aborted: false, truncated: false },
};

const HOST: Env = { PATH: path.resolve("bin") };

/** Runs a command through the real `GitRunner` and the gate, over a scripted process. */
function setup({ writing = true, hostEnv = HOST }: { writing?: boolean; hostEnv?: Env } = {}) {
  const started: ExecSpec[] = [];
  const exec: Exec = {
    run: (spec) => {
      started.push(spec);
      return Promise.resolve(DONE);
    },
  };
  const scope = {
    ...{ slug: "octo-org/widgets-testbed", run: "r1", defaultBranch: "main" },
    ...{ folder: FOLDER, writing: () => writing },
  };
  const gate = createGitGate(exec, scope);
  const git = new GitRunner({ exec: gate, hostEnv });
  const run = (args: readonly string[], options: Partial<GitRunOptions> = {}) => {
    const remote = ["ls-remote", "fetch", "push"].includes(args[0] ?? "");
    const auth = { url: URL_, credentials: { username: "u", password: "invented" } };
    return git.run(args, {
      ...{ cwd: FOLDER, gitDir: path.join(FOLDER, "git") },
      ...(remote ? { auth, transfer: true } : {}),
      ...options,
    });
  };
  return { run, gate, scope, started };
}
type Env = Readonly<Record<string, string | undefined>>;

describe("live check: what git may do", () => {
  const allowed: [string, string[]][] = [
    ["a push of one commit to a branch of the run", [...PUSH, `${ID}:${OWN}`]],
    ["a push of a commit with a long id", [...PUSH, `${"a".repeat(64)}:${OWN}`]],
    ["the look before a push", ["ls-remote", "--symref", "--", URL_, OWN, "HEAD"]],
    ["the look after a push", ["ls-remote", "--", URL_, OWN]],
    ["a fetch of its branch", [...FETCH, URL_, `+${OWN}:refs/hail/head`]],
    ["a fetch of the default branch", [...FETCH, URL_, "+refs/heads/main:refs/hail/head"]],
    ["a local command", ["rev-parse", "HEAD"]],
    ["a comparison as text", ["diff", "--text", ID, ID]],
  ];
  for (const [what, args] of allowed) {
    it(`is ${what}`, async () => {
      const { run, gate, started } = setup();
      await run(args);
      assert.equal(started.length, 1);
      assert.deepEqual(gate.refused, []);
    });
  }

  const elsewhere = "https://github.com/octo-org/widgets.git";
  const refused: [string, string[], RegExp][] = [
    ["a push to the default branch", [...PUSH, `${ID}:refs/heads/main`], /shared branch/u],
    ["... in another case", [...PUSH, `${ID}:refs/heads/MAIN`], /shared branch/u],
    ["... by its short name", [...PUSH, `${ID}:main`], /shared branch/u],
    ["a push to the rules branch", [...PUSH, `${ID}:refs/heads/live-check-rules`], /shared/u],
    ["a push to another run", [...PUSH, `${ID}:refs/heads/live-check/r2/head`], /something else/u],
    ["a push to a person's branch", [...PUSH, `${ID}:refs/heads/topic`], /something else/u],
    ["a forced push by a plus", [...PUSH, `+${ID}:${OWN}`], /something else/u],
    ["a forced push by an option", ["push", "--force", ...PUSH.slice(1), `${ID}:${OWN}`], /shape/u],
    ["a deletion", [...PUSH, `:${OWN}`], /something else/u],
    ["a tag", [...PUSH, `${ID}:refs/tags/live-check/r1/x`], /something else/u],
    ["a push of a short id", [...PUSH, `${ID.slice(0, 12)}:${OWN}`], /something else/u],
    ["a push of a name", [...PUSH, `HEAD:${OWN}`], /something else/u],
    ["two branches at once", [...PUSH, `${ID}:${OWN}`, `${ID}:${OWN}2`], /shape/u],
    ["a push elsewhere", [...PUSH.slice(0, -1), elsewhere, `${ID}:${OWN}`], /shape/u],
    ["a push to a remote by name", [...PUSH.slice(0, -1), "origin", `${ID}:${OWN}`], /shape/u],
    ["a look elsewhere", ["ls-remote", "--", elsewhere, OWN], /shape/u],
    ["a look at everything", ["ls-remote", "--", URL_], /shape/u],
    ["a look with a program", ["ls-remote", "--upload-pack=x", "--", URL_, OWN], /shape/u],
    ["a fetch with a program", ["fetch", "--upload-pack=x", ...FETCH.slice(1), URL_], /shape/u],
    ["a fetch elsewhere", [...FETCH, elsewhere, `+${OWN}:refs/hail/head`], /shape/u],
    ["a fetch into a branch", [...FETCH, URL_, `+${OWN}:refs/heads/main`], /shape/u],
    ["a person's branch fetched", [...FETCH, URL_, "+refs/heads/x:refs/hail/head"], /shape/u],
    ["config", ["config", "url.x.insteadOf", "y"], /not on the list/u],
    ["remote", ["remote", "add", "origin", "x"], /not on the list/u],
    ["submodule", ["submodule", "update"], /not on the list/u],
    ["clone", ["clone", "--", "a", "b"], /not on the list/u],
    ["an address in a local command", ["init", "--", elsewhere], /an address/u],
    ["an address without a scheme", ["init", "--", "git@github.com:a/b"], /an address/u],
    ["a template", ["init", "--template=x"], /names a program, a template/u],
    ["an output file", ["diff", "--output=/x", ID, ID], /an output file/u],
    ["an output file as a word of its own", ["diff", "--output", "/x", ID], /an output file/u],
    ["an output file by a short form", ["diff", "--outp=/x", ID, ID], /an output file/u],
    ["an output file elsewhere", ["diff-tree", "--output=/x", ID], /an output file/u],
    ["a program in a local command", ["diff", "--ext-diff"], /names a program/u],
  ];
  for (const [what, args, why] of refused) {
    it(`is not ${what}`, async () => {
      const { run, gate, started } = setup();
      await assert.rejects(run(args), (error: unknown) => error instanceof GateRefusedError);
      assert.deepEqual(started, []);
      assert.match(gate.refused.join(), why);
      assert.doesNotMatch(gate.refused.join(), /octo-org|refs\/|github/u, "no argument is shown");
    });
  }

  it("is no push before writes are open", async () => {
    const { run, gate, started } = setup({ writing: false });
    await assert.rejects(run([...PUSH, `${ID}:${OWN}`]), GateRefusedError);
    assert.deepEqual(started, []);
    assert.match(gate.refused.join(), /before writes are open/u);
  });

  it("is nothing with another program, other options or another environment", async () => {
    const { run, scope, started } = setup();
    await run(["rev-parse", "HEAD"]);
    await run([...PUSH, `${ID}:${OWN}`]);
    const [local, push] = started;
    assert.ok(local && push);
    assert.equal(await gitRefusal(local, scope), null);
    assert.equal(await gitRefusal({ ...local, command: "sh" }, scope), "another program");
    const more = ["-c", "url.x.insteadOf=y", ...local.args];
    for (const args of [more, local.args.slice(2)]) {
      assert.equal(await gitRefusal({ ...local, args }, scope), "other fixed options");
    }
    const withEnv = (spec: ExecSpec, env: Record<string, string>) =>
      gitRefusal({ ...spec, env: { ...spec.env, ...env } }, scope);
    for (const [name, value] of [
      ["GIT_SSH", "x"],
      ["GIT_SSH_COMMAND", "x"],
      ["GIT_ASKPASS", "x"],
      ["GIT_PROXY_COMMAND", "x"],
      ["GIT_EXEC_PATH", "x"],
      ["git_ssh", "x"],
      ["HTTPS_PROXY", "x"],
      ["https_proxy", "x"],
      ["GIT_DIR", path.resolve("elsewhere")],
      ["GIT_WORK_TREE", path.join(FOLDER, "..")],
      ["GIT_CONFIG_GLOBAL", "x"],
      ["GIT_CONFIG_COUNT", "2"],
      ["GIT_CONFIG_KEY_0", "url.x.insteadOf"],
      ["GIT_CONFIG_KEY_1", "http.https://github.com/.extraheader"],
    ] as const) {
      const why = (await withEnv(push, { [name]: value })) ?? "";
      assert.ok(why.includes(`the variable ${name}`), `${name}: ${why}`);
    }
    assert.notEqual(
      await withEnv(local, { GIT_CONFIG_COUNT: "1" }),
      null,
      "a header without a remote",
    );
  });

  it("is nothing for a host whose environment brings a proxy", async () => {
    const { run, gate } = setup({ hostEnv: { HTTPS_PROXY: "http://invented.example" } });
    await assert.rejects(run(["rev-parse", "HEAD"]), GateRefusedError);
    assert.deepEqual(gate.refused, ["git: the variable HTTPS_PROXY, a proxy"]);
  });
});

describe("live check: where git may work", () => {
  let root: string;
  let scope: GitScope;
  const at = (...parts: string[]): string => path.join(root, ...parts);
  before(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "hail-git-gate-test-"));
    for (const dir of ["run/tree", "run/git", "other"]) await mkdir(at(dir), { recursive: true });
    // A junction needs no privilege on Windows; elsewhere the kind is ignored.
    await symlink(at("other"), at("run", "link"), "junction");
    await symlink(at("nowhere"), at("run", "dangling"), "junction");
    scope = { ...setup().scope, folder: at("run") };
  });
  after(() => rm(root, { recursive: true }));

  /** A finished command as `GitRunner` builds it, moved to other places. */
  async function refusal(args: string[], cwd: string, gitDir: string | null, more: Env = {}) {
    const { run, started } = setup();
    // The gate of `setup` knows another folder, so what `init` would make is added afterwards.
    const [first, ...rest] = args;
    await run(first === "init" ? ["init"] : args);
    const [spec] = started;
    assert.ok(spec);
    const all = first === "init" ? [...spec.args, ...rest] : spec.args;
    const env = { ...spec.env, ...more } as Record<string, string>;
    delete env["GIT_DIR"];
    if (gitDir !== null) env["GIT_DIR"] = gitDir;
    return gitRefusal({ ...spec, args: all, cwd, env }, scope);
  }

  const CWD = /^a working directory outside/u;
  const COMMANDS = [
    ["clean", "-ffdx"],
    ["checkout", "--force", "x"],
    [...PUSH, `${ID}:${OWN}`],
  ];
  for (const args of COMMANDS) {
    it(`${args[0] ?? ""}: only in the run's own folder, and only with a repository named there`, async () => {
      const [tree, git] = [at("run", "tree"), at("run", "git")];
      assert.equal(await refusal(args, tree, git), null);
      assert.equal(await refusal(args, at("run"), at("run", "new", "git")), null, "not made yet");
      assert.match((await refusal(args, at("other"), git)) ?? "", CWD);
      assert.match((await refusal(args, root, git)) ?? "", CWD, "the folder above");
      assert.match((await refusal(args, at("run", "link"), git)) ?? "", CWD, "through a link");
      assert.match((await refusal(args, at("run", "dangling"), git)) ?? "", CWD);
      assert.equal(await refusal(args, tree, null), "the variable GIT_DIR is missing");
      assert.equal(await refusal(args, tree, ""), "the variable GIT_DIR is missing");
      const outside = "the variable GIT_DIR names a place outside the run's own folder";
      const places = [at("other"), at("run", "link", "git"), `${at("run", "link")}/../git`];
      for (const place of [...places, "../../other"]) {
        assert.equal(await refusal(args, tree, place), outside, place);
      }
      const work = { GIT_WORK_TREE: at("run", "link") };
      assert.match((await refusal(args, tree, git, work)) ?? "", /GIT_WORK_TREE names a place/u);
    });
  }

  it("init: may go without a repository, but makes one only in the run's own folder", async () => {
    const init = (dir: string) => ["init", "--bare", "--", dir];
    assert.equal(await refusal(init("x"), at("run"), null), null);
    assert.equal(await refusal(init(at("run", "x")), at("run"), null), null);
    assert.match((await refusal(init("x"), at("other"), null)) ?? "", CWD);
    const loose = "a new repository whose folder does not follow --";
    for (const words of [[at("other")], ["-b", "main"], ["--", "x", at("other")], ["--"]]) {
      assert.equal(await refusal(["init", ...words], at("run"), null), loose, words.join(" "));
    }
    assert.equal(await refusal(["init", "--quiet"], at("run"), null), null, "in place");
    for (const place of [at("other", "x"), at("run", "link", "x")]) {
      assert.match(
        (await refusal(init(place), at("run"), null)) ?? "",
        /^a new repository outside/u,
      );
    }
  });
});

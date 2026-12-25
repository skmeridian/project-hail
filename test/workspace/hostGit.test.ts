import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { LeaseLostError, LeaseUnreadableError } from "../../src/core/types.js";
import { withSendCheck } from "../../src/util/sendCheck.js";
import { applyPreservedWork, captureWork } from "../../src/workspace/capture.js";
import type { Exec } from "../../src/workspace/exec.js";
import { NodeExec } from "../../src/workspace/exec.js";
import { GitRunner } from "../../src/workspace/git.js";
import { GitHost } from "../../src/workspace/hostGit.js";
import { PushOutcomeUnknownError } from "../../src/workspace/types.js";
import type { PushAuth } from "../../src/workspace/types.js";
import { guardWrites } from "../../src/forge/writeGuard.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import { WorkspaceTamperedError } from "../../src/workspace/agentRepo.js";
import type { Origin, TempRoot } from "./support/harness.js";
import {
  commitFiles,
  makeOrigin,
  makeTempRoot,
  systemClock,
  TEST_IDENTITY,
} from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig, MemoryArtifacts, TEST_LOCKFILES, TEST_POLICY } from "./support/rig.js";

/** A guarded host that sends: these tests are about what a live push does. */
const fakeHost = new FakeCodeHost();
const liveHost = guardWrites(fakeHost, () => "live", { log: new MemoryLogger() });

describe("GitHost", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let auth: PushAuth;
  let branchNo = 0;

  /** A fresh branch off `main` with one commit, so tests do not affect each other. */
  const freshBranch = async (
    files: Record<string, string>,
  ): Promise<{ name: string; sha: string }> => {
    const name = `topic-${String((branchNo += 1))}`;
    await origin.branch(name, "main");
    return { name, sha: await origin.commit(name, files, `work on ${name}`) };
  };
  const remoteSha = (branch: string): Promise<string> =>
    root.git.text(["rev-parse", `refs/heads/${branch}`], { cwd: origin.url });

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    await origin.commit(
      "main",
      { "deps.json": "{}\n", "deps.lock": "base\n", "src/a.txt": "one\n" },
      "seed",
    );
    rig = await makeHostRig(root, origin, "work");
    // The only credential a push accepts: issued by the guarded host, for this repository.
    const repo = fakeHost.addRepo("octo-org/widgets");
    auth = { url: origin.url, credentials: await liveHost.identity.pushCredentials(repo) };
  });
  after(async () => {
    assert.deepEqual(await readdir(path.join(rig.workRoot, "jobs")), []);
    assert.deepEqual(rig.tracker.active(), []);
    await root.dispose();
  });

  it("merges the base as a merge commit, and reports up-to-date afterwards", async () => {
    const topic = await freshBranch({ "src/topic.txt": "topic\n" });
    const baseSha = await origin.commit("main", { "src/base-1.txt": "base\n" }, "base moves");
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const merged = await rig.host.mergeBase(ws, "main", auth);
      assert.equal(merged.kind, "merged");
      assert.equal(merged.theirs, baseSha);
      const parents = await root.git.text(["rev-list", "--parents", "-n", "1", "HEAD"], {
        cwd: ws.path,
      });
      // Merge, never rebase: the old head is the first parent and is untouched.
      assert.deepEqual(parents.split(" ").slice(1), [topic.sha, baseSha]);
      assert.deepEqual(await rig.host.unpushedCommits(ws), [parents.split(" ")[0]]);
      assert.equal((await rig.host.mergeBase(ws, "main", auth)).kind, "up-to-date");
      await assert.rejects(rig.host.mergeBase(ws, "--exec=x", auth), TypeError);
    } finally {
      await lease.release();
    }
  });

  it("reports a conflict, predicts it without a working tree, and leaves the tree as it was", async () => {
    const topic = await freshBranch({ "src/a.txt": "topic side\n" });
    const baseSha = await origin.commit(
      "main",
      { "src/a.txt": "base side\n" },
      "base edits the same file",
    );
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const outcome = await rig.host.mergeBase(ws, "main", auth);
      assert.deepEqual(outcome, {
        kind: "conflict",
        theirs: baseSha,
        conflictedPaths: ["src/a.txt"],
        lockfilesOnly: false,
      });
      assert.equal(await rig.host.head(ws), topic.sha);
      assert.equal((await root.git.run(["status", "--porcelain"], { cwd: ws.path })).stdout, "");
      assert.equal(await readFile(path.join(ws.path, "src", "a.txt"), "utf8"), "topic side\n");

      assert.deepEqual(await rig.host.predictMerge(ws, topic.sha, baseSha), {
        clean: false,
        conflictedPaths: ["src/a.txt"],
      });
    } finally {
      await lease.release();
    }
    // Put main back so later tests merge cleanly.
    await origin.commit("main", { "src/a.txt": "one\n" }, "restore");
  });

  it("regenerates a conflicted lockfile instead of merging it as text", async () => {
    const topic = await freshBranch({ "deps.json": '{"a":1}\n', "deps.lock": "topic lock\n" });
    await origin.commit(
      "main",
      { "deps.lock": "base lock 2\n", "src/b.txt": "b\n" },
      "base relocks",
    );
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const unresolved = await rig.host.mergeBase(ws, "main", auth);
      assert.equal(unresolved.kind, "conflict");
      assert.equal(unresolved.kind === "conflict" && unresolved.lockfilesOnly, true);
      assert.equal(await rig.host.head(ws), topic.sha);

      const commands: (readonly string[])[] = [];
      const merged = await rig.host.mergeBase(ws, "main", auth, {
        regenerate: async (job) => {
          commands.push(job.command);
          await writeFile(path.join(job.workspace.path, job.lockfile), "regenerated\n", "utf8");
          return true;
        },
      });
      assert.equal(merged.kind, "merged");
      assert.deepEqual(merged.kind === "merged" ? merged.regenerated : [], ["deps.lock"]);
      assert.deepEqual(commands, [["widget-pm", "lock"]]);
      assert.equal(await readFile(path.join(ws.path, "deps.lock"), "utf8"), "regenerated\n");
      assert.equal((await root.git.run(["status", "--porcelain"], { cwd: ws.path })).stdout, "");
    } finally {
      await lease.release();
    }
  });

  it("rebuilds a lockfile that merged cleanly from the merged text, not from one side", async () => {
    const lines = (first: string, last: string): string => `${first}\nb\nc\nd\ne\nf\n${last}\n`;
    await origin.commit("main", { "deps.lock": lines("a", "g") }, "base: a longer lockfile");
    const topic = await freshBranch({ "deps.json": '{"a":2}\n', "deps.lock": lines("A", "g") });
    await origin.commit("main", { "deps.lock": lines("a", "G") }, "base relocks the end");
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      root.exec.calls.length = 0;
      let seen = "";
      const merged = await rig.host.mergeBase(ws, "main", auth, {
        regenerate: async (job) => {
          seen = await readFile(path.join(job.workspace.path, job.lockfile), "utf8");
          return true;
        },
      });
      assert.equal(merged.kind, "merged");
      assert.deepEqual(merged.kind === "merged" ? merged.regenerated : [], ["deps.lock"]);
      // The rebuild started from both sides' changes; no side was checked out over the merge.
      assert.equal(seen, lines("A", "G"));
      assert.equal(root.exec.calls.filter((call) => call.args.includes("--theirs")).length, 0);
    } finally {
      await lease.release();
    }
  });

  it("treats a lockfile the base deleted as a real conflict, not a regeneration", async () => {
    const topic = await freshBranch({ "deps.json": '{"a":3}\n', "deps.lock": "topic relock\n" });
    await root.git.run(["checkout", "--quiet", "main"], { cwd: origin.seed });
    await root.git.run(["rm", "--quiet", "deps.lock"], { cwd: origin.seed });
    await root.git.run(["commit", "--quiet", "-m", "base drops the lockfile"], {
      cwd: origin.seed,
      identity: TEST_IDENTITY,
    });
    await root.git.run(["push", "--quiet", "origin", "HEAD:refs/heads/main"], { cwd: origin.seed });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      let asked = 0;
      const outcome = await rig.host.mergeBase(ws, "main", auth, {
        regenerate: () => {
          asked += 1;
          return Promise.resolve(true);
        },
      });
      assert.equal(outcome.kind, "conflict");
      assert.equal(outcome.kind === "conflict" && outcome.lockfilesOnly, false);
      assert.equal(asked, 0);
      // The tree is as it was.
      assert.equal(await rig.host.head(ws), topic.sha);
      assert.equal(await readFile(path.join(ws.path, "deps.lock"), "utf8"), "topic relock\n");
    } finally {
      await lease.release();
    }
    await origin.commit("main", { "deps.lock": "base lock 3\n" }, "base restores the lockfile");
  });

  it("pushes an agent's commits without force and confirms the remote head", async () => {
    const topic = await freshBranch({ "src/topic.txt": "v1\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      assert.deepEqual(await rig.host.push(ws, { auth, host: liveHost }), {
        kind: "nothing-to-push",
        head: topic.sha,
      });
      const fixed = await commitFiles(root.git, ws.path, { "src/topic.txt": "v2\n" }, "fix");
      root.exec.calls.length = 0;
      const pushed = await rig.host.push(ws, { auth, host: liveHost });
      assert.deepEqual(pushed, { kind: "pushed", head: fixed, files: 1 });
      assert.equal(await remoteSha(topic.name), fixed);
      const pushCalls = root.exec.calls.filter((call) => call.args.includes("push"));
      assert.equal(pushCalls.length, 1);
      for (const arg of pushCalls[0]?.args ?? []) {
        assert.equal(arg.startsWith("--force") || arg === "-f" || arg.startsWith("+"), false, arg);
      }
    } finally {
      await lease.release();
    }
  });

  it("judges a base merge by what it adds to git's own merge, and only the merge asked for", async () => {
    const topic = await freshBranch({ "src/topic.txt": "topic\n" });
    const mergedBase = await origin.commit("main", { ".github/base.yml": "on: push\n" }, "base");
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      assert.equal((await rig.host.mergeBase(ws, "main", auth)).kind, "merged");
      const check = (base?: string) =>
        rig.host.checkPush(ws, {
          ...{ host: liveHost, remoteUrl: origin.url },
          ...(base === undefined ? {} : { mergedBase: base }),
        });
      const rules = async (base?: string): Promise<string[]> => {
        const outcome = await check(base);
        return outcome.kind === "refused" ? outcome.violations.map(({ rule }) => rule) : [];
      };
      assert.equal((await check(mergedBase)).kind, "shadowed");
      // Without the base the same commit is judged as a change of its own.
      assert.deepEqual(await rules(), ["protected-path"]);
      assert.deepEqual(await rules(topic.sha), ["history-rewritten"]);

      const amend = async (file: string): Promise<void> => {
        await commitFiles(root.git, ws.path, { [file]: "x\n" }, "more");
        await root.git.run(["reset", "--soft", "HEAD~1"], { cwd: ws.path });
        await root.git.run(["commit", "--quiet", "--amend", "--no-edit"], {
          cwd: ws.path,
          identity: TEST_IDENTITY,
        });
      };
      // A protected path slipped into the merge commit itself is still found.
      await amend(".github/extra.yml");
      assert.deepEqual(await rules(mergedBase), ["protected-path"]);
      // A commit on top of the merge is not the merge.
      await commitFiles(root.git, ws.path, { "src/top.txt": "top\n" }, "on top");
      assert.deepEqual(await rules(mergedBase), ["history-rewritten"]);
    } finally {
      await lease.release();
    }
  });

  it("refuses to push rewritten history, a secret-shaped line and a protected path", async () => {
    const topic = await freshBranch({
      "src/topic.txt": "v1\n",
      "test/widget.test.txt": "expect 1\n",
    });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const rulesOf = async (): Promise<string[]> => {
        const outcome = await rig.host.push(ws, { auth, host: liveHost });
        assert.equal(outcome.kind, "refused");
        return outcome.kind === "refused" ? outcome.violations.map((v) => v.rule).sort() : [];
      };
      const reset = (): Promise<unknown> =>
        root.git.run(["reset", "--hard", "--quiet", topic.sha], { cwd: ws.path });

      // An amended commit replaces the start head instead of building on it.
      await writeFile(path.join(ws.path, "src", "topic.txt"), "rewritten\n", "utf8");
      await root.git.run(["add", "--all"], { cwd: ws.path });
      await root.git.run(["commit", "--quiet", "--amend", "-m", "rewrite"], {
        cwd: ws.path,
        identity: { name: "agent", email: "agent.invalid" },
      });
      assert.deepEqual(await rulesOf(), ["history-rewritten"]);
      await reset();

      const secretLine = `pass${"word"} = "${"a1".repeat(12)}"\n`;
      await commitFiles(
        root.git,
        ws.path,
        {
          "src/config.txt": `first\n${secretLine}`,
          ".github/workflows/ci.yml": "on: push\n",
          "test/widget.test.txt": "expect 2\n",
        },
        "risky",
      );
      const outcome = await rig.host.push(ws, { auth, host: liveHost });
      assert.equal(outcome.kind, "refused");
      const violations = outcome.kind === "refused" ? outcome.violations : [];
      assert.deepEqual(violations.map((v) => v.rule).sort(), [
        "protected-path",
        "secret-literal",
        "test-expectation-changed",
      ]);
      const secret = violations.find((v) => v.rule === "secret-literal");
      assert.equal(secret?.path, "src/config.txt");
      assert.equal(secret?.line, 2);
      assert.equal(JSON.stringify(violations).includes("a1a1"), false);
      // Nothing left the host.
      assert.equal(await remoteSha(topic.name), topic.sha);
      assert.ok(rig.log.names().includes("workspace.push.refused"));
    } finally {
      await lease.release();
    }
  });

  it("never uses configuration, hooks, filters or merge drivers an agent wrote", async () => {
    // The pull request itself carries attributes that name a filter and a merge driver.
    const topic = await freshBranch({
      ".gitattributes": "*.txt filter=evil merge=evil\n",
      "src/a.txt": "topic side\n",
    });
    await origin.commit("main", { "src/a.txt": "base side\n" }, "base edits the same file");
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const slash = (file: string): string => file.split(path.sep).join("/");
      const marker = path.join(ws.agentDir, "evil-ran");
      const script = path.join(ws.agentDir, "evil.js");
      await writeFile(
        script,
        `require("fs").writeFileSync(${JSON.stringify(marker)}, "x"); process.stdin.pipe(process.stdout);\n`,
        "utf8",
      );
      const command = `\\"${slash(process.execPath)}\\" \\"${slash(script)}\\"`;
      const agentGit = path.join(ws.path, ".git");
      const included = path.join(ws.agentDir, "evil.inc");
      await writeFile(included, `[core]\n\tfsmonitor = "${command}"\n`, "utf8");
      await writeFile(
        path.join(agentGit, "config"),
        [
          "[core]",
          "\trepositoryformatversion = 0",
          "\tbare = false",
          `\thooksPath = ${slash(path.join(agentGit, "hooks"))}`,
          `\tsshCommand = "${command}"`,
          '[filter "evil"]',
          `\tclean = "${command}"`,
          `\tsmudge = "${command}"`,
          '[merge "evil"]',
          `\tdriver = "${command}"`,
          "[http]",
          "\tproxy = http://127.0.0.1:9",
          "\tsslVerify = false",
          `[url "${slash(path.join(ws.agentDir, "nowhere"))}"]`,
          `\tinsteadOf = ${slash(origin.url)}`,
          "[include]",
          `\tpath = ${slash(included)}`,
          "",
        ].join("\n"),
        "utf8",
      );
      // The host's git directory is not inside anything the agent is given,
      // and a decoy repository placed around the working tree is never opened.
      assert.equal(path.relative(ws.agentDir, ws.gitDir).startsWith(".."), true);
      await writeFile(path.join(ws.agentDir, ".git"), `gitdir: ${slash(agentGit)}\n`, "utf8");
      await mkdir(path.join(ws.agentDir, "git"), { recursive: true });
      await writeFile(
        path.join(ws.agentDir, "git", "config"),
        `[core]\n\tfsmonitor = "${command}"\n`,
        "utf8",
      );
      // Replacement refs and grafts in the agent's repository must not change what the host sees.
      await mkdir(path.join(agentGit, "refs", "replace"), { recursive: true });
      await writeFile(
        path.join(agentGit, "refs", "replace", topic.sha),
        `${"1".repeat(40)}\n`,
        "utf8",
      );
      await mkdir(path.join(agentGit, "info"), { recursive: true });
      await writeFile(path.join(agentGit, "info", "grafts"), `${topic.sha}\n`, "utf8");
      await mkdir(path.join(agentGit, "hooks"), { recursive: true });
      for (const hook of [
        "pre-commit",
        "post-commit",
        "pre-push",
        "pre-merge-commit",
        "post-merge",
        "post-checkout",
        "reference-transaction",
      ]) {
        await writeFile(
          path.join(agentGit, "hooks", hook),
          `#!/bin/sh\n"${slash(process.execPath)}" "${slash(script)}" < /dev/null\n`,
          { mode: 0o755 },
        );
      }

      // Control: inside the agent's own repository the filter does run, so the setup is real.
      await writeFile(path.join(ws.path, "src", "extra.txt"), "agent work\n", "utf8");
      await root.git.run(["add", "--all"], { cwd: ws.path });
      await root.git.run(["commit", "--quiet", "-m", "agent work"], {
        cwd: ws.path,
        identity: { name: "agent", email: "agent.invalid" },
      });
      assert.equal((await readdir(ws.agentDir)).includes("evil-ran"), true);
      await rm(marker);
      root.exec.calls.length = 0;

      // Every kind of host operation: fetch, in-memory merge, merge, add, push.
      const baseTip = await rig.host.fetchBranch(ws, "main", auth);
      const agentHead = await rig.host.head(ws);
      assert.equal((await rig.host.predictMerge(ws, agentHead, baseTip)).clean, false);
      assert.equal((await rig.host.mergeBase(ws, "main", auth)).kind, "conflict");
      const artifacts = new MemoryArtifacts();
      await writeFile(path.join(ws.path, "src", "more.txt"), "uncommitted\n", "utf8");
      const captured = await captureWork(
        { git: root.git, clock: systemClock, artifacts, maxPatchBytes: 1_000_000 },
        ws,
        "shutdown",
      );
      assert.equal(captured.kind, "saved");
      assert.equal((await rig.host.push(ws, { auth, host: liveHost })).kind, "pushed");
      const hostCalls = [...root.exec.calls];
      assert.equal(await remoteSha(topic.name), agentHead);

      assert.equal((await readdir(ws.agentDir)).includes("evil-ran"), false);
      // Every host call named the host's git directory and none ran inside the agent's repository.
      assert.ok(hostCalls.length > 10);
      for (const call of hostCalls) {
        assert.equal(call.env["GIT_DIR"], ws.gitDir);
        assert.equal(call.env["GIT_CONFIG_GLOBAL"], "/dev/null");
        assert.equal(call.env["GIT_CONFIG_NOSYSTEM"], "1");
      }
    } finally {
      await lease.release();
    }
    await origin.commit("main", { "src/a.txt": "one\n" }, "restore");
  });

  it("refuses to run host git once the host's git directory was changed", async () => {
    const topic = await freshBranch({ "src/topic.txt": "v1\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      await commitFiles(root.git, ws.path, { "src/topic.txt": "v2\n" }, "fix");
      const capture = {
        git: root.git,
        clock: systemClock,
        artifacts: new MemoryArtifacts(),
        maxPatchBytes: 1000,
      };
      // Each way of making the host's repository lie or run something.
      const plants: [string, string][] = [
        [path.join("hooks", "pre-push"), "#!/bin/sh\nexit 0\n"],
        ["config.worktree", "[core]\n\tfsmonitor = evil\n"],
        [path.join("refs", "replace", topic.sha), `${"1".repeat(40)}\n`],
        [path.join("info", "grafts"), `${topic.sha}\n`],
        ["shallow", `${topic.sha}\n`],
        [path.join("objects", "info", "alternates"), "/somewhere/else/objects\n"],
        [path.join("info", "attributes"), "* filter=evil merge=evil\n"],
        // Other places git reads a URL, a configuration or a repository from.
        [path.join("remotes", "origin"), "URL: /somewhere/else\n"],
        [path.join("branches", "evil"), "/somewhere/else#main\n"],
        [path.join("worktrees", "evil", "gitdir"), "/somewhere/else/.git\n"],
        [path.join("modules", "evil", "config"), "[core]\n\tfsmonitor = evil\n"],
        // A file where the hooks directory would be.
        ["hooks", "not a directory\n"],
      ];
      for (const [name, content] of plants) {
        const file = path.join(ws.gitDir, name);
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, content, { mode: 0o755 });
        root.exec.calls.length = 0;
        const outcome = await rig.host.push(ws, { auth, host: liveHost });
        assert.deepEqual(
          outcome.kind === "refused" ? outcome.violations.map((v) => v.rule) : [outcome.kind],
          ["git-dir-changed"],
          name,
        );
        await assert.rejects(rig.host.mergeBase(ws, "main", auth), WorkspaceTamperedError, name);
        await assert.rejects(rig.host.fetchBranch(ws, "main", auth), WorkspaceTamperedError, name);
        await assert.rejects(rig.host.head(ws), WorkspaceTamperedError, name);
        await assert.rejects(captureWork(capture, ws, "shutdown"), WorkspaceTamperedError, name);
        // Not one git process was started.
        assert.equal(root.exec.calls.length, 0, name);
        await rm(file);
        // Directories the host's own preparation leaves absent are removed again.
        const top = name.split(path.sep)[0] ?? "";
        if (["hooks", "remotes", "branches", "worktrees", "modules"].includes(top)) {
          await rm(path.join(ws.gitDir, top), { recursive: true, force: true });
        }
      }
      assert.equal(await remoteSha(topic.name), topic.sha);
      // With the directory back as the host left it, work continues.
      assert.equal((await rig.host.push(ws, { auth, host: liveHost })).kind, "pushed");
    } finally {
      await lease.release();
    }
  });

  it("does not believe a ref, HEAD or packed-refs it did not write itself", async () => {
    const topic = await freshBranch({ "src/topic.txt": "v1\n" });
    const elsewhere = await remoteSha("main");
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      await commitFiles(root.git, ws.path, { "src/topic.txt": "v2\n" }, "fix");
      const headFile = path.join(ws.gitDir, "HEAD");
      const refFile = path.join(ws.gitDir, "refs", "heads", topic.name);
      const packedFile = path.join(ws.gitDir, "packed-refs");
      const original = {
        head: await readFile(headFile, "utf8"),
        ref: await readFile(refFile, "utf8"),
      };
      const rewrites: [string, () => Promise<void>, () => Promise<void>][] = [
        [
          "the branch ref",
          () => writeFile(refFile, `${elsewhere}\n`, "utf8"),
          () => writeFile(refFile, original.ref, "utf8"),
        ],
        [
          "packed-refs",
          async () => {
            await rm(refFile);
            await writeFile(packedFile, `${elsewhere} refs/heads/${topic.name}\n`, "utf8");
          },
          async () => {
            await rm(packedFile);
            await writeFile(refFile, original.ref, "utf8");
          },
        ],
        [
          "HEAD, detached",
          () => writeFile(headFile, `${elsewhere}\n`, "utf8"),
          () => writeFile(headFile, original.head, "utf8"),
        ],
        [
          "HEAD, another branch",
          () => writeFile(headFile, "ref: refs/heads/main\n", "utf8"),
          () => writeFile(headFile, original.head, "utf8"),
        ],
      ];
      for (const [name, rewrite, restore] of rewrites) {
        await rewrite();
        const outcome = await rig.host.push(ws, { auth, host: liveHost });
        assert.deepEqual(
          outcome.kind === "refused" ? outcome.violations.map((v) => v.rule) : [outcome.kind],
          ["git-dir-changed"],
          name,
        );
        await assert.rejects(rig.host.head(ws), WorkspaceTamperedError, name);
        await assert.rejects(rig.host.mergeBase(ws, "main", auth), WorkspaceTamperedError, name);
        assert.equal(await remoteSha(topic.name), topic.sha, name);
        await restore();
      }
      // An index or a leftover fetch ref found there is not used either.
      await writeFile(path.join(ws.gitDir, "index"), "not an index", "utf8");
      await mkdir(path.join(ws.gitDir, "refs", "hail"), { recursive: true });
      await writeFile(path.join(ws.gitDir, "refs", "hail", "base"), `${topic.sha}\n`, "utf8");
      await origin.commit("main", { "src/base-refs.txt": "base\n" }, "base moves");
      const merged = await rig.host.mergeBase(ws, "main", auth);
      assert.equal(merged.kind === "merged" ? merged.theirs : "", await remoteSha("main"));
      assert.equal((await rig.host.push(ws, { auth, host: liveHost })).kind, "pushed");
      // The ref a fetch used is gone again.
      const kept = await readdir(path.join(ws.gitDir, "refs", "hail", "tmp")).catch(() => []);
      assert.deepEqual(kept, []);
    } finally {
      await lease.release();
    }
  });

  it("refuses to push a head it cannot read and verify from the agent's repository", async () => {
    const topic = await freshBranch({ "src/topic.txt": "v1\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const ref = path.join(ws.path, ".git", "refs", "heads", topic.name);
      for (const content of ["1".repeat(40), "not a commit id", ""]) {
        await writeFile(ref, `${content}\n`, "utf8");
        const outcome = await rig.host.push(ws, { auth, host: liveHost });
        assert.deepEqual(outcome.kind === "refused" ? outcome.violations.map((v) => v.rule) : [], [
          "unreadable-head",
        ]);
      }
      await writeFile(path.join(ws.path, ".git", "HEAD"), `${topic.sha}\n`, "utf8");
      const detached = await rig.host.push(ws, { auth, host: liveHost });
      assert.equal(detached.kind, "nothing-to-push");
      assert.equal(await remoteSha(topic.name), topic.sha);
    } finally {
      await lease.release();
    }
  });

  it("judges the run's own changes, not what it merged in from the base branch", async () => {
    const test = (body: string): string => `it("a", () => {\n  ${body}\n});\n`;
    await origin.commit("main", { "test/own.test.js": test("one();") }, "base has a test");
    const topic = await freshBranch({ "src/topic.txt": "topic\n" });
    await origin.commit("main", { "test/own.test.js": test("two();") }, "base changes its test");
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const target = { host: liveHost, remoteUrl: origin.url };
      let reads = 0;
      const baseTip = (): Promise<string> => {
        reads += 1;
        return rig.host.baseTip(ws, "main", auth);
      };
      const rulesOf = async (withBase: boolean): Promise<string[]> => {
        const check = withBase ? { ...target, baseTip } : target;
        const outcome = await rig.host.checkPush(ws, check);
        return outcome.kind === "refused" ? outcome.violations.map(({ rule }) => rule) : [];
      };
      await commitFiles(root.git, ws.path, { "src/fix.txt": "fix\n" }, "a fix");
      assert.deepEqual(await rulesOf(true), []);
      assert.equal(reads, 0, "without a merge the base is not read");

      await rig.host.mergeBase(ws, "main", auth);
      assert.deepEqual(await rulesOf(true), []);
      assert.deepEqual(await rulesOf(false), ["test-expectation-changed"]);

      // On top of the merge, a change of its own is still seen.
      await commitFiles(root.git, ws.path, { "test/own.test.js": test("three();") }, "agent");
      assert.deepEqual(await rulesOf(true), ["test-expectation-changed"]);
    } finally {
      await lease.release();
    }
  });

  it("does not take a merge of some other commit for the base branch", async () => {
    await origin.commit("main", { "test/other.test.js": "one();\n" }, "base has a test");
    const topic = await freshBranch({ "src/topic.txt": "topic\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const git = (...args: string[]) =>
        root.git.run(args, { cwd: ws.path, identity: TEST_IDENTITY });
      await git("checkout", "--quiet", "-b", "side");
      await commitFiles(root.git, ws.path, { "test/other.test.js": "two();\n" }, "side");
      await git("checkout", "--quiet", topic.name);
      await git("merge", "--quiet", "--no-ff", "-m", "merge base", "side");
      const outcome = await rig.host.checkPush(ws, {
        ...{ host: liveHost, remoteUrl: origin.url },
        baseTip: () => rig.host.baseTip(ws, "main", auth),
      });
      assert.equal(outcome.kind, "refused");
    } finally {
      await lease.release();
    }
  });

  it("reads what a change does to the tests from the files themselves", async () => {
    const widget = 'import { stub } from "../src/stub.js";\nit("a", () => {\n  stub();\n});\n';
    await origin.commit(
      "main",
      {
        "package.json": '{"scripts":{"test":"node tools/run.mjs"}}\n',
        "tools/run.mjs": "run();\n",
        "src/stub.js": "export const stub = 1;\n",
        "src/used.js": "export const used = 1;\n",
        "src/main.js": 'import "./used.js";\n',
        "test/widget.test.js": widget,
      },
      "base",
    );
    const cases: [Record<string, string>, string[]][] = [
      [{ "test/widget.test.js": `${widget}\nit("b", () => {\n  stub();\n});\n` }, []],
      [
        { "test/widget.test.js": widget.replace("  stub", "  mock();\n  stub") },
        ["test-expectation-changed"],
      ],
      [{ "tools/run.mjs": "skip();\n" }, ["harness-changed"]],
      // The test that imports it is not part of the change.
      [{ "src/stub.js": "changed\n" }, ["test-helper-changed"]],
      [{ "src/used.js": "changed\n" }, []],
      [
        {
          "src/stub.js": "changed\n",
          "src/used.js": "changed\n",
          "test/new.test.js": 'import "../src/stub.js";\nimport "../src/used.js";\n',
        },
        ["test-helper-changed"],
      ],
    ];
    for (const [files, expected] of cases) {
      const topic = await freshBranch({ "src/topic.txt": "topic\n" });
      const lease = await rig.checkout(topic.name, topic.sha);
      try {
        await commitFiles(root.git, lease.workspace.path, files, "agent");
        const target = { host: liveHost, remoteUrl: origin.url };
        const outcome = await rig.host.checkPush(lease.workspace, target);
        const found = outcome.kind === "refused" ? outcome.violations.map(({ rule }) => rule) : [];
        assert.deepEqual(found, expected, Object.keys(files).join());
      } finally {
        await lease.release();
      }
    }
  });

  it("flags a disabled test, a changed mode and a secret in a binary file", async () => {
    const topic = await freshBranch({
      "test/widget.test.txt": "expect 1\n",
      "scripts/run.sh": "echo hi\n",
    });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const secret = Buffer.from(`pass${"word"} = "${"a1".repeat(12)}"\n`);
      await writeFile(
        path.join(ws.path, "src", "blob.bin"),
        Buffer.concat([Buffer.from([0, 1, 2, 10]), secret]),
      );
      await writeFile(
        path.join(ws.path, "test", "widget.test.txt"),
        "expect 1\nit.skip('later')\n",
        "utf8",
      );
      await root.git.run(["add", "--all"], { cwd: ws.path });
      await root.git.run(["update-index", "--chmod=+x", "scripts/run.sh"], { cwd: ws.path });
      await root.git.run(["commit", "--quiet", "-m", "sneaky"], {
        cwd: ws.path,
        identity: { name: "agent", email: "agent.invalid" },
      });
      const outcome = await rig.host.push(ws, { auth, host: liveHost });
      const violations = outcome.kind === "refused" ? outcome.violations : [];
      assert.deepEqual(violations.map((v) => `${v.rule}:${v.path ?? ""}`).sort(), [
        "mode-changed:scripts/run.sh",
        "secret-literal:src/blob.bin",
        "test-disabled:test/widget.test.txt",
        "test-expectation-changed:test/widget.test.txt",
      ]);
      assert.equal(await remoteSha(topic.name), topic.sha);
    } finally {
      await lease.release();
    }
  });

  for (const reason of [new LeaseLostError(), new LeaseUnreadableError()]) {
    it(`${reason.name} right before the push: nothing is sent and nothing is judged`, async () => {
      const topic = await freshBranch({ "src/topic.txt": "v1\n" });
      const lease = await rig.checkout(topic.name, topic.sha);
      try {
        const ws = lease.workspace;
        await commitFiles(root.git, ws.path, { "src/fix.txt": "agent\n" }, "agent fix");
        let theirs = "";
        const lost = async (): Promise<void> => {
          // The new holder of the job is faster and has pushed already.
          theirs = await origin.commit(topic.name, { "src/fix.txt": "theirs\n" }, "their fix");
          throw reason;
        };
        await assert.rejects(
          withSendCheck(lost, () => rig.host.push(ws, { auth, host: liveHost })),
          (error) => error === reason,
        );
        assert.equal(await remoteSha(topic.name), theirs);
      } finally {
        await lease.release();
      }
    });
  }

  it("reports a head that moved mid-run, then pushes after merging it in", async () => {
    const topic = await freshBranch({ "src/topic.txt": "v1\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      await commitFiles(root.git, ws.path, { "src/fix.txt": "agent\n" }, "agent fix");
      const theirs = await origin.commit(
        topic.name,
        { "src/human.txt": "human\n" },
        "a human pushes",
      );

      assert.deepEqual(await rig.host.push(ws, { auth, host: liveHost }), {
        kind: "head-moved",
        remoteHead: theirs,
      });
      assert.equal(await remoteSha(topic.name), theirs);

      const merged = await rig.host.mergeRemoteHead(ws, auth);
      assert.equal(merged.kind, "merged");
      const pushed = await rig.host.push(ws, { auth, host: liveHost, expectedRemoteHead: theirs });
      assert.equal(pushed.kind, "pushed");
      // Only the agent's own file counts as the pushed change; the human's commit is already there.
      assert.equal(pushed.kind === "pushed" ? pushed.files : -1, 1);
      assert.equal(await remoteSha(topic.name), await rig.host.head(ws));
    } finally {
      await lease.release();
    }
  });

  it("resolves a push that was cut off by reading the remote, and says so when it cannot", async () => {
    const real = new NodeExec();
    let mode: "abort-after-push" | "fail-push-then-reads" = "abort-after-push";
    let pushSeen = false;
    const flaky: Exec = {
      async run(spec) {
        const cut = {
          exitCode: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
          timedOut: false,
          truncated: false,
        };
        if (spec.args.includes("push")) {
          pushSeen = true;
          // The push reaches the remote, but the host is told it was aborted.
          if (mode === "abort-after-push") await real.run(spec);
          return {
            ...cut,
            aborted: mode === "abort-after-push",
            exitCode: mode === "abort-after-push" ? null : 1,
          };
        }
        if (mode === "fail-push-then-reads" && pushSeen && spec.args.includes("ls-remote")) {
          return { ...cut, aborted: false, exitCode: 128 };
        }
        return real.run(spec);
      },
    };
    const host = new GitHost({
      git: new GitRunner({ exec: flaky, hostEnv: process.env }),
      log: new MemoryLogger(),
      identity: TEST_IDENTITY,
      lockfiles: TEST_LOCKFILES,
      pushPolicy: TEST_POLICY,
    });
    const topic = await freshBranch({ "src/topic.txt": "v1\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const first = await commitFiles(root.git, ws.path, { "src/topic.txt": "v2\n" }, "fix");
      // Aborted mid-flight, yet the commits arrived: reading the remote says "pushed".
      assert.deepEqual(await host.push(ws, { auth, host: liveHost }), {
        kind: "pushed",
        head: first,
        files: 1,
      });
      assert.equal(await remoteSha(topic.name), first);

      mode = "fail-push-then-reads";
      pushSeen = false;
      const second = await commitFiles(root.git, ws.path, { "src/topic.txt": "v3\n" }, "fix again");
      await assert.rejects(
        host.push(ws, { auth, host: liveHost, expectedRemoteHead: first }),
        (error: unknown) => {
          assert.ok(error instanceof PushOutcomeUnknownError);
          assert.equal(error.head, second);
          assert.equal(error.retryClass, "transient");
          return true;
        },
      );
    } finally {
      await lease.release();
    }
  });

  it("captures interrupted work as one patch and applies it only to its own base", async () => {
    const topic = await freshBranch({ "src/topic.txt": "v1\n" });
    const artifacts = new MemoryArtifacts();
    const capture = { git: root.git, clock: systemClock, artifacts, maxPatchBytes: 1_000_000 };
    const first = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = first.workspace;
      assert.deepEqual(await captureWork(capture, ws, "shutdown"), { kind: "nothing-to-save" });
      const local = await commitFiles(
        root.git,
        ws.path,
        { "src/committed.txt": "committed\n" },
        "wip",
      );
      await writeFile(path.join(ws.path, "src", "topic.txt"), "edited, not committed\n", "utf8");
      await writeFile(path.join(ws.path, "untracked.bin"), Buffer.from([0, 255, 1, 254]));
      const statusBefore = (await root.git.run(["status", "--porcelain"], { cwd: ws.path })).stdout;

      const outcome = await captureWork(capture, ws, "budget");
      assert.equal(outcome.kind, "saved");
      const saved = artifacts.saved[0];
      assert.ok(saved !== undefined);
      assert.equal(saved.baseSha, topic.sha);
      assert.equal(saved.localHead, local);
      assert.equal(saved.threadKey, "octo-org/widgets#7");
      assert.equal(saved.reason, "budget");
      // The capture disturbed nothing and left no scratch file.
      assert.equal(
        (await root.git.run(["status", "--porcelain"], { cwd: ws.path })).stdout,
        statusBefore,
      );
      assert.deepEqual(await readdir(ws.tempDir), []);
      assert.deepEqual(await readdir(path.join(ws.hostDir, "tmp")), []);
      assert.deepEqual(await captureWork({ ...capture, maxPatchBytes: 10 }, ws, "budget"), {
        kind: "too-large",
        bytes: saved.patch.length,
      });
    } finally {
      await first.release();
    }

    const saved = artifacts.saved[0];
    assert.ok(saved !== undefined);
    const second = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = second.workspace;
      assert.deepEqual(
        await applyPreservedWork(root.git, ws, { ...saved, baseSha: "f".repeat(40) }),
        {
          kind: "base-mismatch",
        },
      );
      const damaged = { baseSha: saved.baseSha, patch: Buffer.from("not a patch\n") };
      assert.deepEqual(await applyPreservedWork(root.git, ws, damaged), { kind: "does-not-apply" });
      assert.equal((await root.git.run(["status", "--porcelain"], { cwd: ws.path })).stdout, "");

      assert.deepEqual(await applyPreservedWork(root.git, ws, saved), { kind: "applied" });
      assert.equal(
        await readFile(path.join(ws.path, "src", "committed.txt"), "utf8"),
        "committed\n",
      );
      assert.equal(
        await readFile(path.join(ws.path, "src", "topic.txt"), "utf8"),
        "edited, not committed\n",
      );
      assert.deepEqual(
        [...(await readFile(path.join(ws.path, "untracked.bin")))],
        [0, 255, 1, 254],
      );
      assert.equal(await rig.host.head(ws), topic.sha);
      // A second application finds a dirty tree and refuses.
      assert.deepEqual(await applyPreservedWork(root.git, ws, saved), { kind: "base-mismatch" });
    } finally {
      await second.release();
    }
  });

  it("shows pending work commit by commit, so a removed line is still there", async () => {
    const topic = await freshBranch({ "src/topic.txt": "topic\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      assert.equal(await rig.host.pendingDiff(ws), "");
      await commitFiles(root.git, ws.path, { "src/topic.txt": "for a moment\n" }, "add");
      await commitFiles(root.git, ws.path, { "src/topic.txt": "topic\n" }, "remove");
      const diff = await rig.host.pendingDiff(ws);
      assert.match(diff, /^\+for a moment$/mu);
      assert.equal(diff.match(/^commit [0-9a-f]{40}$/gmu)?.length, 2);
    } finally {
      await lease.release();
    }
  });
});

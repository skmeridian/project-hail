import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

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
import { agentConfig, WorkspaceTamperedError } from "../../src/workspace/agentRepo.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { commitFiles, systemClock, TEST_FORMAT, TEST_IDENTITY } from "./support/harness.js";
import type { PushRig } from "./support/pushRig.js";
import { makePushRig } from "./support/pushRig.js";
import type { HostRig } from "./support/rig.js";
import { MemoryArtifacts, TEST_LOCKFILES, TEST_POLICY } from "./support/rig.js";

/** A guarded host that sends: these tests are about what a live push does. */
const fakeHost = new FakeCodeHost();
const liveHost = guardWrites(fakeHost, () => "live", { log: new MemoryLogger() });

describe("GitHost", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let auth: PushAuth;
  let freshBranch: PushRig["freshBranch"];
  let remoteSha: PushRig["remoteSha"];
  let dispose: PushRig["dispose"];

  before(async () => {
    ({ root, origin, rig, auth, freshBranch, remoteSha, dispose } = await makePushRig(
      fakeHost,
      liveHost,
    ));
  });
  after(() => dispose());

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

  it("creates a hail branch at exactly the saved commit and treats that commit as already done", async () => {
    const topic = await freshBranch({ "src/new-branch.txt": "base\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const commit = await commitFiles(
        root.git,
        lease.workspace.path,
        { "src/new-branch.txt": "saved\n" },
        "saved",
      );
      const request = {
        ...{ host: liveHost, auth, branch: "hail/issue-7/round-1", base: topic.sha, commit },
        baseTip: () => Promise.resolve(topic.sha),
      };
      assert.deepEqual(await rig.host.pushNewBranch(lease.workspace, request), {
        kind: "pushed",
        head: commit,
        files: 1,
      });
      assert.equal(await remoteSha("hail/issue-7/round-1"), commit);
      assert.deepEqual(await rig.host.pushNewBranch(lease.workspace, request), {
        kind: "already",
        head: commit,
      });
    } finally {
      await lease.release();
    }
  });

  it("does not replace an existing new branch, including an ancestor of the saved commit", async () => {
    const topic = await freshBranch({ "src/taken.txt": "base\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const commit = await commitFiles(
        root.git,
        lease.workspace.path,
        { "src/taken.txt": "ours\n" },
        "ours",
      );
      const name = "hail/issue-8/round-1";
      await origin.branch(name, topic.sha);
      const before = await remoteSha(name);
      const request = {
        ...{ host: liveHost, auth, branch: name, base: topic.sha, commit },
        baseTip: () => Promise.resolve(topic.sha),
      };
      assert.deepEqual(await rig.host.pushNewBranch(lease.workspace, request), {
        kind: "branch-taken",
        head: before,
      });
      assert.equal(await remoteSha(name), before);
    } finally {
      await lease.release();
    }
  });

  it("refuses the default branch and invalid or non-hail branch names before sending", async () => {
    const topic = await freshBranch({ "src/names.txt": "base\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const commit = await commitFiles(
        root.git,
        lease.workspace.path,
        { "src/names.txt": "next\n" },
        "next",
      );
      const request = {
        ...{ host: liveHost, auth, base: topic.sha, commit },
        baseTip: () => Promise.resolve(topic.sha),
      };
      await root.git.run(["update-ref", "refs/heads/hail/default", topic.sha], { cwd: origin.url });
      await root.git.run(["symbolic-ref", "HEAD", "refs/heads/hail/default"], { cwd: origin.url });
      const defaultBranch = await rig.host.pushNewBranch(lease.workspace, {
        ...request,
        branch: "hail/default",
      });
      await root.git.run(["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: origin.url });
      assert.equal(defaultBranch.kind, "refused");
      await assert.rejects(
        rig.host.pushNewBranch(lease.workspace, { ...request, branch: "hail/bad name" }),
        TypeError,
      );
      await assert.rejects(
        rig.host.pushNewBranch(lease.workspace, { ...request, branch: "other/branch" }),
        TypeError,
      );
    } finally {
      await lease.release();
    }
  });

  it("applies push policy and requires the exact saved workspace head", async () => {
    const topic = await freshBranch({ "src/policy.txt": "base\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const changed = await commitFiles(
        root.git,
        lease.workspace.path,
        { ".github/workflows/check.yml": "on: push\n" },
        "policy",
      );
      const request = {
        ...{ host: liveHost, auth, branch: "hail/policy", base: topic.sha, commit: changed },
        baseTip: () => Promise.resolve(topic.sha),
      };
      const blocked = await rig.host.pushNewBranch(lease.workspace, request);
      assert.equal(blocked.kind, "refused");
      assert.equal(
        blocked.kind === "refused" &&
          blocked.violations.some(({ rule }) => rule === "protected-path"),
        true,
      );
      const mismatch = await rig.host.pushNewBranch(lease.workspace, {
        ...request,
        branch: "hail/mismatch",
        commit: topic.sha,
      });
      assert.equal(mismatch.kind, "refused");
      assert.equal(
        mismatch.kind === "refused" &&
          mismatch.violations.some(({ rule }) => rule === "commit-changed"),
        true,
      );
    } finally {
      await lease.release();
    }
  });

  it("only creates: a branch that somebody makes meanwhile stays where it is", async () => {
    const topic = await freshBranch({ "src/race.txt": "base\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const { path: cwd } = lease.workspace;
      const commit = await commitFiles(root.git, cwd, { "src/race.txt": "ours\n" }, "ours");
      const branch = "hail/race";
      const exec: Exec = {
        run: async (spec) => {
          // An ancestor of ours: a plain push would move it forward.
          if (spec.args.includes("push")) await origin.branch(branch, topic.sha);
          return root.exec.run(spec);
        },
      };
      const host = new GitHost({
        git: new GitRunner({ exec, hostEnv: process.env }),
        ...{ log: new MemoryLogger(), identity: TEST_IDENTITY },
        ...{ lockfiles: TEST_LOCKFILES, pushPolicy: TEST_POLICY },
      });
      const request = {
        ...{ host: liveHost, auth, branch, base: topic.sha, commit },
        baseTip: () => Promise.resolve(topic.sha),
      };
      assert.deepEqual(await host.pushNewBranch(lease.workspace, request), {
        ...{ kind: "branch-taken", head: topic.sha },
      });
      assert.equal(await remoteSha(branch), topic.sha);
    } finally {
      await lease.release();
    }
  });

  it("does not contact a remote in shadow mode", async () => {
    const topic = await freshBranch({ "src/shadow.txt": "base\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const commit = await commitFiles(
        root.git,
        lease.workspace.path,
        { "src/shadow.txt": "next\n" },
        "next",
      );
      const shadow = guardWrites(fakeHost, () => "shadow", { log: new MemoryLogger() });
      const before = root.exec.calls.length;
      const outcome = await rig.host.pushNewBranch(lease.workspace, {
        ...{ host: shadow, auth, branch: "hail/shadow", base: topic.sha, commit },
        baseTip: () => Promise.resolve(topic.sha),
      });
      assert.deepEqual(outcome, { kind: "shadowed", head: commit, files: 1 });
      assert.equal(
        root.exec.calls
          .slice(before)
          .some(({ args }) => args.includes("ls-remote") || args.includes("push")),
        false,
      );
    } finally {
      await lease.release();
    }
  });

  it("reads back a branch after a send error and reports an unreadable result as unknown", async () => {
    const topic = await freshBranch({ "src/readback.txt": "base\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      let unreadable = false;
      const makeHost = (): GitHost => {
        let sends = 0;
        const exec: Exec = {
          run: async (spec) => {
            const command = spec.args.find((arg) => ["push", "ls-remote"].includes(arg));
            if (sends > 1 && unreadable && command === "ls-remote")
              throw new Error("remote unavailable");
            const result = await root.exec.run(spec);
            if (command === "push") {
              sends += 1;
              throw new Error("connection closed after push");
            }
            return result;
          },
        };
        return new GitHost({
          git: new GitRunner({ exec, hostEnv: process.env }),
          log: new MemoryLogger(),
          identity: TEST_IDENTITY,
          lockfiles: TEST_LOCKFILES,
          pushPolicy: TEST_POLICY,
        });
      };
      const commit = await commitFiles(
        root.git,
        lease.workspace.path,
        { "src/readback.txt": "next\n" },
        "next",
      );
      const request = {
        ...{ host: liveHost, auth, branch: "hail/readback", base: topic.sha, commit },
        baseTip: () => Promise.resolve(topic.sha),
      };
      const host = makeHost();
      const confirmed = await host.pushNewBranch(lease.workspace, request);
      assert.deepEqual(confirmed, { kind: "pushed", head: commit, files: 1 });

      const other = await commitFiles(
        root.git,
        lease.workspace.path,
        { "src/readback.txt": "later\n" },
        "later",
      );
      unreadable = true;
      const unknown = await host
        .pushNewBranch(lease.workspace, {
          ...request,
          branch: "hail/unknown",
          commit: other,
        })
        .catch((error: unknown) => error);
      assert.ok(
        unknown instanceof PushOutcomeUnknownError,
        unknown instanceof Error ? `${unknown.name}: ${unknown.message}` : JSON.stringify(unknown),
      );
    } finally {
      await lease.release();
    }
  });

  it("does not take a branch whose name only ends alike for its own", async () => {
    const topic = await freshBranch({ "src/neighbour.txt": "base\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const commit = await commitFiles(
        root.git,
        lease.workspace.path,
        { "src/neighbour.txt": "next\n" },
        "next",
      );
      const branch = "hail/neighbour";
      const push = async (at: string) => {
        const beside = `refs/heads/aaa/refs/heads/${branch}`;
        await root.git.run(["push", "--force", "--", origin.url, `${at}:${beside}`], {
          cwd: lease.workspace.path,
        });
        const exec: Exec = {
          run: (spec) =>
            spec.args.includes("push")
              ? Promise.reject(new Error("connection closed before the push"))
              : root.exec.run(spec),
        };
        const host = new GitHost({
          git: new GitRunner({ exec, hostEnv: process.env }),
          ...{ log: new MemoryLogger(), identity: TEST_IDENTITY },
          ...{ lockfiles: TEST_LOCKFILES, pushPolicy: TEST_POLICY },
        });
        return host.pushNewBranch(lease.workspace, {
          ...{ host: liveHost, auth, branch, base: topic.sha, commit },
          baseTip: () => Promise.resolve(topic.sha),
        });
      };
      // Neither "pushed" with the same commit there, nor "taken" with another one.
      await assert.rejects(push(commit), /before the push/u);
      await assert.rejects(push(topic.sha), /before the push/u);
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

  it("compares a base merge with the merge the attributes of the base ask for", async () => {
    const file = "test/names.list";
    const start = { [file]: "first\n", ".gitattributes": "*.list merge=union\n" };
    await origin.commit("main", start, "a list both sides add to");
    const topic = await freshBranch({ [file]: "first\nours\n" });
    const mergedBase = await origin.commit("main", { [file]: "first\ntheirs\n" }, "base");
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      assert.equal((await rig.host.mergeBase(ws, "main", auth)).kind, "merged");
      const at = { host: liveHost, remoteUrl: origin.url, mergedBase };
      const outcome = await rig.host.checkPush(ws, at);
      assert.deepEqual([outcome.kind, "files" in outcome && outcome.files], ["shadowed", 0]);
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
          agentConfig(process.platform, TEST_FORMAT),
          "[core]",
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

      // Every kind of host operation: fetch, merge, add, push.
      await rig.host.fetchBranch(ws, "main", auth);
      const agentHead = await rig.host.head(ws);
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
      // Every host call named the host's git directory, or the copy it made of the agent's
      // objects, and none ran inside the agent's repository.
      const copies = path.join(ws.hostDir, "tmp", "objects-");
      assert.ok(hostCalls.length > 10);
      for (const call of hostCalls) {
        const gitDir = call.env["GIT_DIR"] ?? "";
        assert.ok(gitDir === ws.gitDir || gitDir.startsWith(copies), gitDir);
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

  it("reports a moved head before anything is pushed", async () => {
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
      root.exec.calls.length = 0;
      assert.deepEqual(await rig.host.push(ws, { auth, host: liveHost }), {
        kind: "head-moved",
        remoteHead: theirs,
      });
      assert.equal(await remoteSha(topic.name), theirs);
      const pushes = root.exec.calls.filter((call) => call.args.includes("push"));
      assert.equal(pushes.length, 0);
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
      assert.equal(diff.match(/^commit [0-9a-f]{40,64}$/gmu)?.length, 2);
    } finally {
      await lease.release();
    }
  });
});

import assert from "node:assert/strict";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { applyPreservedWork, captureWork } from "../../src/workspace/capture.js";
import { fingerprintGitDir } from "../../src/workspace/inspect.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { commitFiles, makeOrigin, makeTempRoot, systemClock } from "./support/harness.js";
import type { HostRig } from "./support/rig.js";
import { makeHostRig, MemoryArtifacts } from "./support/rig.js";

describe("GitHost", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let auth: { url: string };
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
    auth = { url: origin.url };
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

      assert.deepEqual(await rig.host.predictMerge(ws.path, topic.sha, baseSha), {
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

  it("pushes an agent's commits without force and confirms the remote head", async () => {
    const topic = await freshBranch({ "src/topic.txt": "v1\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const fingerprint = await fingerprintGitDir(ws.path);
      assert.deepEqual(await rig.host.push(ws, { auth, gitDirFingerprint: fingerprint }), {
        kind: "nothing-to-push",
        head: topic.sha,
      });
      const fixed = await commitFiles(root.git, ws.path, { "src/topic.txt": "v2\n" }, "fix");
      root.exec.calls.length = 0;
      const pushed = await rig.host.push(ws, { auth, gitDirFingerprint: fingerprint });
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

  it("refuses to push rewritten history, a secret-shaped line and a protected path", async () => {
    const topic = await freshBranch({
      "src/topic.txt": "v1\n",
      "test/widget.test.txt": "expect 1\n",
    });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const fingerprint = await fingerprintGitDir(ws.path);
      const rulesOf = async (): Promise<string[]> => {
        const outcome = await rig.host.push(ws, { auth, gitDirFingerprint: fingerprint });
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
      const outcome = await rig.host.push(ws, { auth, gitDirFingerprint: fingerprint });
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

  it("does not run a planted hook and refuses to push once the git directory changed", async () => {
    const topic = await freshBranch({ "src/topic.txt": "v1\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const fingerprint = await fingerprintGitDir(ws.path);
      const marker = path.join(ws.container, "hook-ran");
      const hooks = path.join(ws.path, ".git", "hooks");
      await mkdir(hooks, { recursive: true });
      for (const hook of ["pre-push", "pre-commit", "post-commit", "pre-merge-commit"]) {
        await writeFile(path.join(hooks, hook), `#!/bin/sh\necho ran > "${marker}"\n`, {
          mode: 0o755,
        });
      }
      await commitFiles(root.git, ws.path, { "src/topic.txt": "v2\n" }, "fix");
      const outcome = await rig.host.push(ws, { auth, gitDirFingerprint: fingerprint });
      assert.equal(outcome.kind, "refused");
      assert.deepEqual(outcome.kind === "refused" ? outcome.violations.map((v) => v.rule) : [], [
        "git-dir-changed",
      ]);
      assert.deepEqual(
        (await readdir(ws.container)).filter((name) => name === "hook-ran"),
        [],
      );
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
      const fingerprint = await fingerprintGitDir(ws.path);
      await commitFiles(root.git, ws.path, { "src/fix.txt": "agent\n" }, "agent fix");
      const theirs = await origin.commit(
        topic.name,
        { "src/human.txt": "human\n" },
        "a human pushes",
      );

      assert.deepEqual(await rig.host.push(ws, { auth, gitDirFingerprint: fingerprint }), {
        kind: "head-moved",
        remoteHead: theirs,
      });
      assert.equal(await remoteSha(topic.name), theirs);

      const merged = await rig.host.mergeRemoteHead(ws, auth);
      assert.equal(merged.kind, "merged");
      const pushed = await rig.host.push(ws, {
        auth,
        gitDirFingerprint: fingerprint,
        expectedRemoteHead: theirs,
      });
      assert.equal(pushed.kind, "pushed");
      // Only the agent's own file counts as the pushed change; the human's commit is already there.
      assert.equal(pushed.kind === "pushed" ? pushed.files : -1, 1);
      assert.equal(await remoteSha(topic.name), await rig.host.head(ws));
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
});

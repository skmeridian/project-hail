import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import type { PushAuth } from "../../src/workspace/types.js";
import { guardWrites } from "../../src/forge/writeGuard.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { TEST_IDENTITY } from "./support/harness.js";
import type { PushRig } from "./support/pushRig.js";
import { makePushRig } from "./support/pushRig.js";
import type { HostRig } from "./support/rig.js";
import { rebuildWith } from "./support/rig.js";

/** A guarded host that sends: these tests are about what a live push does. */
const fakeHost = new FakeCodeHost();
const liveHost = guardWrites(fakeHost, () => "live", { log: new MemoryLogger() });

describe("GitHost: merging the base", () => {
  let root: TempRoot;
  let origin: Origin;
  let rig: HostRig;
  let auth: PushAuth;
  let freshBranch: PushRig["freshBranch"];
  let dispose: PushRig["dispose"];

  before(async () => {
    ({ root, origin, rig, auth, freshBranch, dispose } = await makePushRig(fakeHost, liveHost));
  });
  after(() => dispose());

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
      // A push of the merge brings the commits of both sides that the old head lacks.
      const [head = ""] = parents.split(" ");
      const brought = await rig.host.commitsBrought(ws, topic.sha, head);
      assert.deepEqual([...brought].sort(), [head, baseSha].sort());
      assert.deepEqual(await rig.host.commitsBrought(ws, head, head), []);
      await assert.rejects(rig.host.commitsBrought(ws, "--all", head), TypeError);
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
        regenerate: rebuildWith(root.git, (_before, { rule }) => {
          commands.push(rule.command ?? []);
          return "regenerated\n";
        }),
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
        regenerate: rebuildWith(root.git, (before) => (seen = before)),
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
          return Promise.resolve(null);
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
});

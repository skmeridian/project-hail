import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

import { guardWrites } from "../../src/forge/writeGuard.js";
import { readRemoteBranch } from "../../src/workspace/defaultBranch.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import { commitFiles } from "./support/harness.js";
import { makePushRig } from "./support/pushRig.js";
import type { PushRig } from "./support/pushRig.js";

const fake = new FakeCodeHost();
const live = guardWrites(fake, () => "live", { log: new MemoryLogger() });

describe("a push to the default branch", () => {
  let rig: PushRig;
  before(async () => {
    rig = await makePushRig(fake, live);
  });
  after(async () => {
    await rig.dispose();
  });
  const remote = (...args: string[]) => rig.root.git.run(args, { cwd: rig.origin.url });

  /** Commits on a checkout of a branch, lets `meanwhile` change the remote, and pushes. */
  async function push(name: string, sha: string, meanwhile?: () => Promise<unknown>) {
    const lease = await rig.rig.checkout(name, sha);
    try {
      const ws = lease.workspace;
      const made = await commitFiles(rig.root.git, ws.path, { "src/new.txt": "new\n" }, "fix");
      await meanwhile?.();
      const outcome = await rig.rig.host.push(ws, { auth: rig.auth, host: live });
      const rules = outcome.kind === "refused" ? outcome.violations.map(({ rule }) => rule) : [];
      return { kind: outcome.kind, rules, arrived: (await rig.remoteSha(name)) === made };
    } finally {
      await lease.release();
      await remote("symbolic-ref", "HEAD", "refs/heads/main");
    }
  }

  it("is refused, and another branch passes", async () => {
    assert.deepEqual(await push("main", await rig.remoteSha("main")), {
      ...{ kind: "refused", rules: ["default-branch"], arrived: false },
    });
    const topic = await rig.freshBranch({ "src/topic.txt": "v1\n" });
    assert.deepEqual(await push(topic.name, topic.sha), {
      ...{ kind: "pushed", rules: [], arrived: true },
    });
  });

  it("is refused when the branch became the default one after the checkout", async () => {
    const topic = await rig.freshBranch({ "src/topic.txt": "v1\n" });
    const change = () => remote("symbolic-ref", "HEAD", `refs/heads/${topic.name}`);
    assert.deepEqual(await push(topic.name, topic.sha, change), {
      ...{ kind: "refused", rules: ["default-branch"], arrived: false },
    });
  });

  it("is refused for every branch while the remote does not say which one it is", async () => {
    const topic = await rig.freshBranch({ "src/topic.txt": "v1\n" });
    for (const change of [
      () => remote("symbolic-ref", "HEAD", "refs/heads/not-there"),
      () => remote("update-ref", "--no-deref", "HEAD", topic.sha),
    ]) {
      assert.deepEqual(await push(topic.name, topic.sha, change), {
        ...{ kind: "refused", rules: ["default-branch-unknown"], arrived: false },
      });
    }
  });
});

describe("the answer about the branch of a push", () => {
  const [a, b] = ["a".repeat(40), "b".repeat(40)];

  it("is read by whole names, also with Windows line ends", () => {
    const lines = [
      ...["ref: refs/heads/main\tHEAD\r", `${b}\tHEAD\r`],
      ...["ref: refs/heads/topic\trefs/remotes/x/HEAD\r", `${b}\trefs/x/refs/heads/topic\r`],
      `${a}\trefs/heads/topic\r`,
    ];
    assert.deepEqual(readRemoteBranch(lines, "topic"), { head: a, refusal: null });
    assert.equal(readRemoteBranch(lines, "main").refusal?.rule, "default-branch");
  });

  it("says that the default branch is unknown when only other refs name one", () => {
    const lines = ["ref: refs/heads/main\trefs/remotes/x/HEAD", `${a}\trefs/heads/topic`];
    const unknown = "default-branch-unknown";
    assert.equal(readRemoteBranch(lines, "topic").refusal?.rule, unknown);
    assert.equal(readRemoteBranch([], "topic").refusal?.rule, unknown);
  });
});

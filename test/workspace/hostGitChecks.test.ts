import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { LeaseLostError, LeaseUnreadableError, RunnersPausedError } from "../../src/core/types.js";
import { withFurtherSendCheck, withSendCheck } from "../../src/util/sendCheck.js";
import type { PushAuth } from "../../src/workspace/types.js";
import { guardWrites } from "../../src/forge/writeGuard.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { commitFiles, TEST_IDENTITY } from "./support/harness.js";
import type { PushRig } from "./support/pushRig.js";
import { makePushRig } from "./support/pushRig.js";
import type { HostRig } from "./support/rig.js";

/** A guarded host that sends: these tests are about what a live push does. */
const fakeHost = new FakeCodeHost();
const liveHost = guardWrites(fakeHost, () => "live", { log: new MemoryLogger() });

describe("GitHost: what is looked at before a push", () => {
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

  it("refuses a merge of the base branch that leaves out what the base changed", async () => {
    await origin.commit("main", { "src/kept.txt": "one\n", "src/hand.txt": "one\n" }, "base");
    const topic = await freshBranch({ "src/hand.txt": "ours\n" });
    const moved = { "src/kept.txt": "two\n", "src/hand.txt": "theirs\n" };
    const tip = await origin.commit("main", moved, "base changes both");
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      const options = { cwd: ws.path, identity: TEST_IDENTITY };
      await root.git.run(["fetch", "--quiet", origin.url, "main"], options);
      const merge = ["merge", "--quiet", "--strategy=ours", "-m", "merge base", tip];
      await root.git.run(merge, options);
      await commitFiles(root.git, ws.path, { "src/hand.txt": "ours and theirs\n" }, "by hand");
      const push = () =>
        rig.host.push(ws, {
          ...{ auth, host: liveHost },
          baseTip: () => rig.host.baseTip(ws, "main", auth),
        });
      const counted = () =>
        rig.log.events
          .filter(({ name }) => name === "workspace.pushed.settled-by-hand")
          .map(({ fields }) => [fields["files"], fields["gone"], fields["gone_paths"]]);
      const outcome = await push();
      assert.ok(outcome.kind === "refused");
      assert.deepEqual(
        outcome.violations.map(({ rule, path: file }) => [rule, file]),
        [["base-change-lost", "src/kept.txt"]],
      );
      assert.equal(await remoteSha(topic.name), topic.sha);
      assert.deepEqual(counted(), [], "only what was pushed is counted");

      await commitFiles(root.git, ws.path, { "src/kept.txt": "two\n" }, "put it back");
      assert.equal((await push()).kind, "pushed");
      assert.deepEqual(counted(), [[1, 0, []]]);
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
    // One branch for all: nothing is sent, so each checkout starts from the same commit.
    const topic = await freshBranch({ "src/topic.txt": "topic\n" });
    for (const [files, expected] of cases) {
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

  const refusals = [
    new LeaseLostError(),
    new LeaseUnreadableError(),
    new RunnersPausedError("the repository's ownership changed during the job"),
  ];
  for (const reason of refusals) {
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

  it("reports that a push leaves, and sends none that is stopped at the last moment", async () => {
    const topic = await freshBranch({ "src/topic.txt": "v1\n" });
    const lease = await rig.checkout(topic.name, topic.sha);
    try {
      const ws = lease.workspace;
      await commitFiles(root.git, ws.path, { "src/fix.txt": "agent\n" }, "agent fix");
      let left = 0;
      const push = (check: (leaving: boolean) => Promise<void>) =>
        withFurtherSendCheck(
          check,
          () => rig.host.push(ws, { auth, host: liveHost }),
          () => {
            left += 1;
          },
        );
      const late = new LeaseLostError();
      await assert.rejects(
        push((leaving) => (leaving ? Promise.reject(late) : Promise.resolve())),
        (error) => error === late,
      );
      assert.deepEqual([left, await remoteSha(topic.name)], [0, topic.sha]);
      assert.equal((await push(() => Promise.resolve())).kind, "pushed");
      assert.equal(left, 1);
    } finally {
      await lease.release();
    }
  });
});

import assert from "node:assert/strict";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { guardWrites } from "../../src/forge/writeGuard.js";
import type { Exec } from "../../src/workspace/exec.js";
import { GitError, GitRunner } from "../../src/workspace/git.js";
import { oldGitWarning, tooOldForSha256 } from "../../src/workspace/gitVersion.js";
import {
  GitTooOldError,
  initBare,
  objectFormatOf,
  readObjectFormat,
} from "../../src/workspace/objectFormat.js";
import type { ObjectFormat } from "../../src/workspace/objectFormat.js";
import type { WorkspaceLease } from "../../src/workspace/types.js";
import { FakeCodeHost } from "../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../fakes/logger.js";
import { commitFiles, makeOrigin, makeTempRoot } from "./support/harness.js";
import type { Origin, TempRoot } from "./support/harness.js";
import { makeHostRig } from "./support/rig.js";
import type { HostRig } from "./support/rig.js";

const FORMATS: readonly ObjectFormat[] = ["sha1", "sha256"];

describe("a repository's object format", () => {
  let root: TempRoot;
  const origins = new Map<ObjectFormat, { origin: Origin; topic: string }>();
  const of = (format: ObjectFormat): { origin: Origin; topic: string } => {
    const found = origins.get(format);
    assert.ok(found);
    return found;
  };

  before(async () => {
    root = await makeTempRoot();
    for (const format of FORMATS) {
      const origin = await makeOrigin(root, format, format);
      await origin.branch("topic", "main");
      const topic = await origin.commit("topic", { "src/a.txt": "one\n" }, "work");
      origins.set(format, { origin, topic });
    }
  });
  after(() => root.dispose());

  const checkout = (rig: HostRig, format: ObjectFormat): Promise<WorkspaceLease> =>
    rig.manager.acquire({
      repo: { forgeId: "main", slug: "octo-org/widgets" },
      threadKey: "octo-org/widgets#7",
      owner: { kind: "job", id: "job-1" },
      ...{ remoteUrl: of(format).origin.url, branch: "topic", headSha: of(format).topic },
    });

  for (const format of FORMATS) {
    it(`goes from the remote through every repository of a job and back: ${format}`, async () => {
      const { origin, topic } = of(format);
      assert.equal(topic.length, format === "sha256" ? 64 : 40);
      const rig = await makeHostRig(root, origin, `whole-${format}`, { cache: true });
      const lease = await checkout(rig, format);
      try {
        const ws = lease.workspace;
        assert.equal(ws.fromCache, true);
        assert.equal(await readObjectFormat(ws.gitDir), format);
        assert.equal(await readObjectFormat(path.join(ws.path, ".git")), format);

        // What an agent does in its own repository, read back as data.
        const fix = await commitFiles(root.git, ws.path, { "src/a.txt": "two\n" }, "fix");
        assert.equal(await rig.host.adopt(ws), fix);
        const base = await origin.commit("main", { "src/b.txt": "base\n" }, "base moves");
        const fake = new FakeCodeHost();
        const host = guardWrites(fake, () => "live", { log: new MemoryLogger() });
        const credentials = await host.identity.pushCredentials(fake.addRepo("octo-org/widgets"));
        const auth = { url: origin.url, credentials };
        const merged = await rig.host.mergeBase(ws, "main", auth);
        assert.equal(merged.kind, "merged");
        const predicted = await rig.host.predictMerge(ws, fix, base);
        assert.equal(predicted.clean, true);
        const pushed = await rig.host.push(ws, { auth, host });
        assert.equal(pushed.kind, "pushed");
        const there = await root.git.text(["rev-parse", "refs/heads/topic"], { cwd: origin.url });
        assert.equal(there, await rig.host.head(ws));
        assert.equal(there.length, topic.length);
        // The next checkout starts from the head as it is now.
        origins.set(format, { origin, topic: there });
      } finally {
        await lease.release();
      }
      assert.deepEqual(
        rig.tracker.active().map((row) => row.kind),
        ["cache"],
      );
    });
  }

  it("replaces a mirror of the other format, and its row in the ledger", async () => {
    const rig = await makeHostRig(root, of("sha1").origin, "mirror", { cache: true });
    await (await checkout(rig, "sha1")).release();
    const [before, ...none] = rig.tracker.active();
    assert.ok(before);
    assert.deepEqual(none, []);

    const lease = await checkout(rig, "sha256");
    assert.equal(lease.workspace.fromCache, true);
    await lease.release();
    const [now, ...others] = rig.tracker.active();
    assert.deepEqual(others, []);
    assert.equal(now?.locator, before.locator);
    assert.notEqual(now?.id, before.id);
    assert.equal(await readObjectFormat(before.locator), "sha256");
    assert.ok(rig.log.names().includes("workspace.cache.format-changed"));

    // The same format again keeps the mirror and its row.
    await (await checkout(rig, "sha256")).release();
    assert.deepEqual(
      rig.tracker.active().map((row) => row.id),
      [now?.id],
    );
  });

  it("replaces a kept checkout of the other format", async () => {
    const policy = { mode: "per-thread", ttlMs: 60_000 } as const;
    const rig = await makeHostRig(root, of("sha1").origin, "kept", { policy });
    await (await checkout(rig, "sha1")).release();
    const second = await checkout(rig, "sha256");
    assert.equal(second.workspace.reused, false);
    await second.release();
    const third = await checkout(rig, "sha256");
    assert.equal(third.workspace.reused, true);
    await third.release();
  });
});

describe("a git that is too old for SHA-256", () => {
  /** A git that refuses `init --object-format` and says it is `version`. */
  const oldGit = (version: string): GitRunner => {
    const exec: Exec = {
      run: ({ args }) => {
        const asked = args.includes("--version");
        return Promise.resolve({
          ...{ exitCode: asked ? 0 : 129, timedOut: false, aborted: false, truncated: false },
          stdout: Buffer.from(asked ? `git version ${version}\n` : ""),
          stderr: Buffer.from(asked ? "" : "error: unknown option `object-format=sha256'\n"),
        });
      },
    };
    return new GitRunner({ exec, hostEnv: {} });
  };
  const at = { cwd: path.resolve(".") };

  it("is named together with what to install, and is not tried again", async () => {
    const made = initBare(oldGit("2.28.1"), "x.git", "sha256", at);
    await assert.rejects(made, (error: unknown) => {
      assert.ok(error instanceof GitTooOldError);
      assert.equal(error.retryClass, "fatal");
      assert.match(error.message, /SHA-256 commit ids, which git 2\.28 .*install git 2\.29/u);
      return true;
    });
  });

  it("is not blamed for another failure", async () => {
    await assert.rejects(initBare(oldGit("2.45.0"), "x.git", "sha256", at), GitError);
    await assert.rejects(initBare(oldGit("2.28.1"), "x.git", "sha1", at), GitError);
  });

  it("is told from the version", () => {
    const answers = ["1.9.1", "2.28.0", "2.29.0", "2.45.1.windows.1", "3.0.0"].map((version) =>
      tooOldForSha256(`git version ${version}\n`),
    );
    assert.deepEqual(answers, ["1.9", "2.28", null, null, null]);
    assert.equal(tooOldForSha256("something else"), null);
  });

  it("is told to the operator, with what does not work", () => {
    const [none, merges, both] = ["2.38.0", "2.37.9", "2.28.0"].map((version) =>
      oldGitWarning(`git version ${version}`),
    );
    assert.equal(none, null);
    assert.match(merges ?? "", /^git 2\.37 is too old: install 2\.38 or later/u);
    assert.doesNotMatch(merges ?? "", /SHA-256/u);
    assert.match(both ?? "", /below 2\.29 no repository with SHA-256/u);
  });

  it("matters only for a commit id of 64 digits", () => {
    assert.equal(objectFormatOf("ab".repeat(20)), "sha1");
    assert.equal(objectFormatOf("ab".repeat(32)), "sha256");
  });
});

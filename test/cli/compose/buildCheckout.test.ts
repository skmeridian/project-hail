import assert from "node:assert/strict";
import { readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { buildBranchName } from "../../../src/core/buildOpen.js";
import type { TestRuns } from "../../../src/cli/compose/claimTests.js";
import { checkoutsRig } from "./checkouts.support.js";
import { commitFiles } from "../../workspace/support/harness.js";

const rig = checkoutsRig();

describe("build checkouts", () => {
  it("starts at the requested base on a local branch without a remote", async () => {
    const ports = await rig.compose();
    const repoRequest = await rig.requestFor();
    const baseSha = await rig.remoteHead("main");
    const checkout = await ports.buildCheckouts.acquire({
      repo: repoRequest.pull.ref.repo,
      threadKey: "octo-org/widgets#issue-3",
      baseSha,
      defaultBranch: "main",
      issue: 3,
      round: 1,
      jobId: "job-build-1",
      planDigest: "plan-a",
      signal: new AbortController().signal,
    });
    assert.ok(checkout);
    try {
      assert.equal(await checkout.head(), baseSha);
      const branch = await rig.root.git.text(["branch", "--show-current"], { cwd: checkout.cwd });
      assert.equal(branch, buildBranchName(3, 1));
      const remotes = await rig.root.git.text(["remote"], { cwd: checkout.cwd });
      assert.equal(remotes.trim(), "");
    } finally {
      await checkout.release();
    }
    assert.deepEqual(rig.tracker.active(), []);
  });

  it("commits leftovers, measures committed changes, judges and saves only the accepted commit", async () => {
    const ports = await rig.compose();
    const repoRequest = await rig.requestFor();
    const baseSha = await rig.remoteHead("main");
    const request = {
      repo: repoRequest.pull.ref.repo,
      threadKey: "octo-org/widgets#issue-4",
      baseSha,
      defaultBranch: "main",
      issue: 4,
      round: 2,
      jobId: "job-build-2",
      planDigest: "plan-b",
      signal: new AbortController().signal,
    };
    const checkout = await ports.buildCheckouts.acquire(request);
    assert.ok(checkout);
    const commit = await (async () => {
      try {
        await commitFiles(rig.root.git, checkout.cwd, { "src/first.txt": "one\n" }, "first");
        await commitFiles(rig.root.git, checkout.cwd, { "src/second.txt": "two\n" }, "second");
        const measure = await checkout.measure(await checkout.head());
        assert.equal(measure.files, 2);
        await writeFile(path.join(checkout.cwd, "src", "leftover.txt"), "leftover\n");
        assert.equal(await checkout.commitLeftovers(), true);
        const head = await checkout.head();
        const judgement = await checkout.judge(head);
        assert.equal(judgement.kind, "would-push");
        assert.equal(await checkout.save(head), "kept");
        return head;
      } finally {
        await checkout.release();
      }
    })();
    const restored = await ports.buildCheckouts.restore(request, commit);
    assert.ok(restored);
    try {
      assert.equal(await restored.head(), commit);
      assert.equal(await readFile(path.join(restored.cwd, "src", "first.txt"), "utf8"), "one\n");
    } finally {
      await restored.release();
    }
    assert.equal(await ports.buildCheckouts.restore({ ...request, round: 3 }, commit), null);
    assert.equal(
      await ports.buildCheckouts.restore({ ...request, planDigest: "other-plan" }, commit),
      null,
    );
  });

  it("works on its base after the default branch moved, and refuses protected files", async () => {
    const ports = await rig.compose();
    const repoRequest = await rig.requestFor();
    const baseSha = await rig.remoteHead("main");
    const request = {
      repo: repoRequest.pull.ref.repo,
      threadKey: "octo-org/widgets#issue-6",
      baseSha,
      defaultBranch: "main",
      issue: 6,
      round: 1,
      jobId: "job-build-4",
      planDigest: "plan-d",
      signal: new AbortController().signal,
    };
    await rig.origin.commit("main", { "src/moved.txt": "moved\n" }, "move default branch");
    const behind = await ports.buildCheckouts.acquire(request);
    assert.ok(behind);
    try {
      assert.equal(await behind.head(), baseSha);
      await commitFiles(rig.root.git, behind.cwd, { "src/mine.txt": "mine\n" }, "mine");
      const commit = await behind.head();
      assert.deepEqual((await behind.changed(commit))?.paths, ["src/mine.txt"]);
      assert.equal((await behind.judge(commit)).kind, "would-push");
    } finally {
      await behind.release();
    }
    assert.equal(
      await ports.buildCheckouts.acquire({ ...request, baseSha: "a".repeat(baseSha.length) }),
      null,
      "a base that the default branch does not hold",
    );

    const current = await ports.buildCheckouts.acquire({
      ...request,
      baseSha: await rig.remoteHead("main"),
    });
    assert.ok(current);
    try {
      await commitFiles(
        rig.root.git,
        current.cwd,
        { ".github/workflows/check.yml": "name: check\n" },
        "protected",
      );
      assert.equal((await current.judge(await current.head())).kind, "refused");
    } finally {
      await current.release();
    }
  });

  it("preserves work and resumes it in a fresh checkout", async () => {
    const ports = await rig.compose();
    const repoRequest = await rig.requestFor();
    const baseSha = await rig.remoteHead("main");
    const request = {
      repo: repoRequest.pull.ref.repo,
      threadKey: "octo-org/widgets#issue-7",
      baseSha,
      defaultBranch: "main",
      issue: 7,
      round: 1,
      jobId: "job-build-5",
      planDigest: "plan-e",
      signal: new AbortController().signal,
    };
    const first = await ports.buildCheckouts.acquire(request);
    assert.ok(first);
    await writeFile(path.join(first.cwd, "src", "preserved.txt"), "saved work\n");
    const kept = await first.preserve("interrupted");
    assert.equal(kept.kind, "saved");
    await first.release();
    const second = await ports.buildCheckouts.acquire({ ...request, jobId: "job-build-6" });
    assert.ok(second);
    try {
      assert.equal(await second.resume(), "applied");
      assert.equal(
        await readFile(path.join(second.cwd, "src", "preserved.txt"), "utf8"),
        "saved work\n",
      );
    } finally {
      await second.release();
    }
    if (kept.kind === "saved") {
      const third = await ports.buildCheckouts.acquire({ ...request, jobId: "job-build-6" });
      assert.ok(third);
      try {
        assert.equal(await third.resumeWork(kept.id), true);
        assert.equal(
          await readFile(path.join(third.cwd, "src", "preserved.txt"), "utf8"),
          "saved work\n",
        );
      } finally {
        await third.release();
      }
      const other = await ports.buildCheckouts.acquire({
        ...{ ...request, jobId: "job-build-7", threadKey: "octo-org/widgets#issue-8", issue: 8 },
      });
      assert.ok(other);
      try {
        assert.equal(await other.resumeWork(kept.id), false, "kept for another issue");
        assert.equal(await other.resumeWork("no-such-work"), false);
      } finally {
        await other.release();
      }
      await rig.origin.commit("main", { "src/later.txt": "later\n" }, "move the base");
      const late = await ports.buildCheckouts.acquire({ ...request, jobId: "job-build-10" });
      assert.ok(late);
      try {
        assert.equal(await late.resumeWork(kept.id), true, "the work outlives a moved branch");
      } finally {
        await late.release();
      }
      const moved = await ports.buildCheckouts.acquire({
        ...{ ...request, jobId: "job-build-9", baseSha: await rig.remoteHead("main") },
      });
      assert.ok(moved);
      try {
        assert.equal(await moved.resumeWork(kept.id), false, "kept on another base");
      } finally {
        await moved.release();
      }
    }
  });

  it("reads changed paths and regular UTF-8 files only from a commit tree", async () => {
    const ports = await rig.compose();
    const repoRequest = await rig.requestFor();
    const baseSha = await rig.remoteHead("main");
    const request = {
      repo: repoRequest.pull.ref.repo,
      threadKey: "octo-org/widgets#issue-13",
      baseSha,
      defaultBranch: "main",
      issue: 13,
      round: 1,
      jobId: "job-build-13",
      planDigest: "plan-m",
      signal: new AbortController().signal,
    };
    const host = await ports.buildCheckouts.acquire(request);
    assert.ok(host);
    try {
      await writeFile(path.join(host.cwd, "src", "read-me.txt"), "commit text\n");
      await symlink("read-me.txt", path.join(host.cwd, "src", "link.txt"));
      assert.equal(await host.commitLeftovers(), true);
      const commit = await host.head();
      assert.deepEqual(await host.changed(commit), {
        paths: ["src/link.txt", "src/read-me.txt"],
        added: ["src/link.txt", "src/read-me.txt"],
        shortened: [],
      });
      assert.equal(await host.textAt("src/read-me.txt", commit), "commit text\n");
      assert.equal(await host.textAt("src/link.txt", commit), null);
      assert.equal(await host.textAt("src/read-me.txt", baseSha), null);
      const baseFiles = await rig.root.git.text(["ls-tree", "-r", "--name-only", baseSha], {
        cwd: host.cwd,
      });
      const sourcePath = baseFiles.split(/\r?\n/u).find((file) => file.startsWith("src/"));
      assert.ok(sourcePath);
      const renamedPath = `${sourcePath}.renamed`;
      await rig.root.git.run(["mv", sourcePath, renamedPath], { cwd: host.cwd });
      assert.equal(await host.commitLeftovers(), true);
      const renamed = await host.changed(await host.head());
      assert.ok(renamed);
      assert.ok(renamed.paths.includes(sourcePath));
      assert.ok(renamed.paths.includes(renamedPath));
      assert.ok(renamed.added.includes(renamedPath));
      await writeFile(path.join(host.cwd, renamedPath), "");
      assert.equal(await host.commitLeftovers(), true);
      const emptied = await host.changed(await host.head());
      assert.deepEqual(emptied?.shortened, [sourcePath]);
    } finally {
      await host.release();
    }
  });

  it("refuses saving a commit that the judge did not accept", async () => {
    const ports = await rig.compose();
    const repoRequest = await rig.requestFor();
    const checkout = await ports.buildCheckouts.acquire({
      repo: repoRequest.pull.ref.repo,
      threadKey: "octo-org/widgets#issue-5",
      baseSha: await rig.remoteHead("main"),
      defaultBranch: "main",
      issue: 5,
      round: 1,
      jobId: "job-build-3",
      planDigest: "plan-c",
      signal: new AbortController().signal,
    });
    assert.ok(checkout);
    try {
      await assert.rejects(checkout.save(await checkout.head()), /no judge accepted/);
    } finally {
      await checkout.release();
    }
  });

  it("reports a commit with the base tree as nothing to push", async () => {
    const ports = await rig.compose();
    const repoRequest = await rig.requestFor();
    const baseSha = await rig.remoteHead("main");
    const checkout = await ports.buildCheckouts.acquire({
      repo: repoRequest.pull.ref.repo,
      threadKey: "octo-org/widgets#issue-8",
      baseSha,
      defaultBranch: "main",
      issue: 8,
      round: 1,
      jobId: "job-build-7",
      planDigest: "plan-f",
      signal: new AbortController().signal,
    });
    assert.ok(checkout);
    try {
      assert.deepEqual(await checkout.judge(await checkout.head()), {
        kind: "nothing-to-push",
        head: baseSha,
      });
      await assert.rejects(checkout.save(await checkout.head()), /no judge accepted/);
    } finally {
      await checkout.release();
    }
  });

  it("runs configured checks against the requested commit", async () => {
    rig.checks = [
      {
        name: "exact commit marker",
        run: [
          process.execPath,
          "-e",
          "const fs = require('node:fs'); if (fs.readFileSync('src/marker.txt', 'utf8') !== 'checked\\n') process.exit(1);",
        ],
        timeoutMs: 60_000,
      },
    ];
    const ports = await rig.compose();
    const repoRequest = await rig.requestFor();
    const checkout = await ports.buildCheckouts.acquire({
      repo: repoRequest.pull.ref.repo,
      threadKey: "octo-org/widgets#issue-9",
      baseSha: await rig.remoteHead("main"),
      defaultBranch: "main",
      issue: 9,
      round: 1,
      jobId: "job-build-8",
      planDigest: "plan-g",
      signal: new AbortController().signal,
    });
    assert.ok(checkout);
    try {
      await commitFiles(
        rig.root.git,
        checkout.cwd,
        { "src/marker.txt": "checked\n" },
        "checked marker",
      );
      const commit = await checkout.head();
      assert.deepEqual(await checkout.runChecks(commit, new AbortController().signal), {
        kind: "passed",
      });
    } finally {
      await checkout.release();
    }
  });

  it("compares a restored result with the base, not with itself", async () => {
    rig.checks = [
      {
        name: "no marker",
        run: [
          process.execPath,
          "-e",
          "process.exit(require('node:fs').existsSync('src/marker.txt') ? 1 : 0)",
        ],
        timeoutMs: 60_000,
      },
    ];
    const ports = await rig.compose();
    const { pull } = await rig.requestFor();
    const { signal } = new AbortController();
    const request = {
      ...{ repo: pull.ref.repo, threadKey: "octo-org/widgets#issue-11", signal },
      ...{ baseSha: await rig.remoteHead("main"), defaultBranch: "main", issue: 11, round: 1 },
      ...{ jobId: "job-build-11", planDigest: "plan-k" },
    };
    const built = await ports.buildCheckouts.acquire(request);
    assert.ok(built);
    let commit: string;
    try {
      await commitFiles(rig.root.git, built.cwd, { "src/marker.txt": "x\n" }, "marker");
      commit = await built.head();
      assert.equal((await built.judge(commit)).kind, "would-push");
      assert.equal(await built.save(commit), "kept");
    } finally {
      await built.release();
    }
    await rig.origin.commit("main", { "src/even-later.txt": "later\n" }, "move the base");
    const restored = await ports.buildCheckouts.restore({ ...request, jobId: "job-12" }, commit);
    assert.ok(restored);
    try {
      assert.equal((await restored.runChecks(commit, signal)).kind, "failed");
      assert.match(await restored.pendingDiff(), /marker/u, "the secret scan sees the change");
    } finally {
      await restored.release();
    }
  });

  it("refuses a committed symlink that leads outside the checkout", async () => {
    const ports = await rig.compose();
    const repoRequest = await rig.requestFor();
    const checkout = await ports.buildCheckouts.acquire({
      repo: repoRequest.pull.ref.repo,
      threadKey: "octo-org/widgets#issue-10",
      baseSha: await rig.remoteHead("main"),
      defaultBranch: "main",
      issue: 10,
      round: 1,
      jobId: "job-build-9",
      planDigest: "plan-h",
      signal: new AbortController().signal,
    });
    assert.ok(checkout);
    try {
      const outside = path.join(rig.root.dir, "outside.txt");
      await writeFile(outside, "outside\n");
      await symlink(outside, path.join(checkout.cwd, "src", "outside-link.txt"));
      await commitFiles(
        rig.root.git,
        checkout.cwd,
        { "src/trigger.txt": "trigger\n" },
        "link commit",
      );
      assert.equal((await checkout.judge(await checkout.head())).kind, "refused");
    } finally {
      await checkout.release();
    }
  });

  it("proves a failing base test that passes on the head and classifies added-module and unconfigured tests", async () => {
    const calls: string[] = [];
    const ports = await rig.compose(
      undefined,
      (target) =>
        ({
          isHarness: () => false,
          at: (commit, ...overlays) => {
            calls.push(`${target.test}:${commit}:${overlays.length}`);
            if (target.test === "test/added.test.js" && commit === target.base) {
              return Promise.resolve({
                outcome: { kind: "not-found", fileFailed: true },
                harnessChanged: false,
              });
            }
            if (target.test === "test/ordinary.test.js" && commit === target.base) {
              return Promise.resolve({
                outcome: { kind: "failed", testsRun: 1 },
                harnessChanged: false,
              });
            }
            return Promise.resolve({
              outcome: { kind: "passed", testsRun: 1 },
              harnessChanged: false,
            });
          },
        }) satisfies TestRuns,
    );
    const repoRequest = await rig.requestFor();
    const checkout = await ports.buildCheckouts.acquire({
      repo: repoRequest.pull.ref.repo,
      threadKey: "octo-org/widgets#issue-11",
      baseSha: await rig.remoteHead("main"),
      defaultBranch: "main",
      issue: 11,
      round: 1,
      jobId: "job-build-10",
      planDigest: "plan-i",
      signal: new AbortController().signal,
    });
    assert.ok(checkout);
    try {
      await commitFiles(
        rig.root.git,
        checkout.cwd,
        { "src/added-module.js": "export {};\n" },
        "add module",
      );
      const proof = await checkout.proveTests(await checkout.head(), [
        { file: "test/ordinary.test.js", name: "ordinary", needsAddedModule: false },
        { file: "test/added.test.js", name: "added module", needsAddedModule: true },
        { file: "../outside.test.js", name: "unsafe", needsAddedModule: false },
      ]);
      assert.deepEqual(
        proof.map(({ base, head }) => [base, head]),
        [
          ["assertion-failed", "passed"],
          ["load-failed", "passed"],
          ["cannot-run", "cannot-run"],
        ],
      );
      assert.ok(
        calls.some((call) => call.startsWith("test/ordinary.test.js:") && call.endsWith(":1")),
      );
    } finally {
      await checkout.release();
    }
  });
});

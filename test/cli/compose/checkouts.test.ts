import assert from "node:assert/strict";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import { HeadMovedError } from "../../../src/workspace/types.js";
import { formatIssueThreadKey } from "../../../src/util/threadKey.js";
import { commitFiles } from "../../workspace/support/harness.js";
import { checkoutsRig } from "./checkouts.support.js";

describe("composeCheckouts", () => {
  const rig = checkoutsRig();

  it("reads what the base did to the same files, from the remote and at that moment", async () => {
    const ports = await rig.compose();
    const own = { "src/shared.txt": "ours\n", "db/10_ours.sql": "ours\n" };
    const request = await rig.requestFor(own);
    const checkout = await ports.checkouts.acquire(request);
    try {
      const limits = { maxFiles: 20, maxLines: 200 };
      assert.equal(await checkout.baseChanges(limits), null);
      assert.deepEqual(await checkout.takenNames(), []);
      const baseTip = await rig.origin.commit(
        "main",
        { "src/shared.txt": "on the base\n", "db/10_theirs.sql": "theirs\n" },
        "base work",
      );
      const found = await checkout.baseChanges(limits);
      assert.ok(found !== null && found !== "unknown");
      assert.equal(found.baseTip, baseTip);
      assert.deepEqual(
        found.files.map(({ path: file, diff }) => [file, /^\+on the base$/mu.test(diff ?? "")]),
        [["src/shared.txt", true]],
      );
      assert.deepEqual(await checkout.takenNames(), [
        { path: "db/10_ours.sql", takenBy: "db/10_theirs.sql" },
        { path: "src/shared.txt", takenBy: "src/shared.txt" },
      ]);
    } finally {
      await checkout.release();
    }
  });

  it("keeps the commit a dry run accepted, and no other", async () => {
    rig.mode = "shadow";
    const ports = await rig.compose();
    const request = await rig.requestFor();
    await rig.withFix(ports, request, async (checkout) => {
      await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n");
      await checkout.commitLeftovers();
      await assert.rejects(checkout.keepCommit(), /no dry run/u);
      const outcome = await checkout.push("dry-run", await checkout.head());
      assert.equal(outcome.kind, "would-push");
      assert.equal(await checkout.keepCommit(), "kept");
      const [only] = rig.kept;
      assert.deepEqual(
        [only?.headSha, only?.parentSha, only?.remoteSha],
        [outcome.head, request.headSha, request.headSha],
      );
      const [change] = rig.changes;
      assert.deepEqual(change?.files, [{ path: "src/a.txt", added: 1, deleted: 1 }]);
      assert.match(new TextDecoder().decode(change.patch ?? undefined), /^\+fixed$/mu);
    });
    await rig.withFix(ports, request, async (checkout) => {
      await writeFile(path.join(checkout.cwd, "hail.config.yaml"), "a: 1\n");
      await checkout.commitLeftovers();
      assert.equal((await checkout.push("dry-run", await checkout.head())).kind, "refused");
      await assert.rejects(checkout.keepCommit(), /no dry run/u);
    });
    assert.equal(rig.kept.length, 1);
    assert.equal(await rig.remoteHead(request.branch), request.headSha);
  });

  it("measures the round's commit alone and the pull request with it, without what the size limits leave out", async () => {
    rig.mode = "shadow";
    const ports = await rig.compose();
    // Lines of the pull request, not of the round.
    const request = await rig.requestFor({ "src/long.txt": "line\n".repeat(50) });
    // The base branch moves on, which is no line of the round either.
    await rig.origin.commit("main", { "src/base-lines.txt": "later\n".repeat(7) }, "base work");
    await rig.withFix(ports, request, async (checkout) => {
      await writeFile(path.join(checkout.cwd, "src", "a.txt"), "one\ntwo\n");
      await writeFile(path.join(checkout.cwd, "src", "made.gen.txt"), "x\n".repeat(40));
      await checkout.commitLeftovers();
      const lines = async (commit: string) => {
        const { round, pull } = await checkout.measure(commit);
        return [round.changedLines, pull.changedLines];
      };
      const [, before = 0] = await lines(request.headSha);
      assert.ok(before >= 50);
      assert.deepEqual(await lines(request.headSha), [0, before]);
      assert.deepEqual(await lines(await checkout.head()), [3, before + 1]);
    });
  });

  it("keeps the commit without a patch when git cannot make one, and says so once", async () => {
    rig.mode = "shadow";
    const request = await rig.requestFor();
    const run = rig.exec.run.bind(rig.exec);
    rig.exec.run = (spec) =>
      spec.args.some((arg) => arg.startsWith("--output="))
        ? Promise.reject(new TypeError())
        : run(spec);
    await rig.withFix(await rig.compose(), request, async (checkout) => {
      await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n");
      await checkout.commitLeftovers();
      const head = await checkout.head();
      await checkout.push("dry-run", head);
      assert.equal(await checkout.keepCommit(), "kept");
      assert.deepEqual([rig.kept.length, rig.changes], [1, [null]]);
      assert.deepEqual(
        rig.log.events.filter(({ name }) => name === "fix.shadow-patch-missing"),
        [{ name: "fix.shadow-patch-missing", fields: { head, reason: "TypeError" } }],
      );
    });
  });

  it("checks out a kept commit with its own change, and no commit that is not whole", async () => {
    rig.mode = "shadow";
    const ports = await rig.compose();
    const request = await rig.requestFor();
    let fixed = "";
    await rig.withFix(ports, request, async (checkout) => {
      await writeFile(path.join(checkout.cwd, "src", "fix.txt"), "fixed\n");
      await checkout.commitLeftovers();
      assert.equal((await checkout.push("dry-run", await checkout.head())).kind, "would-push");
      fixed = await checkout.head();
      await checkout.keepCommit();
    });
    // The base moves on: its commits are not part of the change.
    await rig.origin.commit("main", { "src/base.txt": "later\n" }, "base work");
    const review = { ...request, profile: "read-only" as const, commitSha: fixed };
    const opened = await ports.unpushedCheckouts.acquire(review);
    assert.ok(opened !== null);
    assert.equal(await readFile(path.join(opened.cwd, "src", "fix.txt"), "utf8"), "fixed\n");
    const at = { cwd: opened.cwd };
    assert.equal(await rig.root.git.text(["rev-parse", "HEAD"], at), fixed);
    assert.equal(await rig.root.git.text(["status", "--porcelain"], at), "");
    assert.equal(await opened.contains(fixed), true, "its own head, not the remote one");
    assert.deepEqual(
      opened.files.map((file) => [file.path, file.status]),
      [
        ["src/a.txt", "added"],
        ["src/fix.txt", "added"],
      ],
    );
    assert.match(opened.diff, /\+fixed/u);
    assert.doesNotMatch(opened.diff, /later/u);
    await opened.release();
    assert.deepEqual(rig.tracker.active(), []);

    const [good] = rig.kept;
    assert.ok(good);
    const other = { ...review, commitSha: "d".repeat(40) };
    assert.equal(await ports.unpushedCheckouts.acquire(other), null, "gone");
    rig.kept = [{ ...good, bundle: good.bundle.slice(0, -40) }];
    assert.equal(await ports.unpushedCheckouts.acquire(review), null, "damaged");
    rig.kept = [{ ...good, remoteSha: "d".repeat(40) }];
    assert.equal(await ports.unpushedCheckouts.acquire(review), null, "built on another head");
    assert.deepEqual(rig.tracker.active(), []);
  });

  it("gives a review checkout at the exact head and refuses one that moved", async () => {
    const ports = await rig.compose();
    const request = await rig.requestFor();
    const checkout = await ports.checkouts.acquire({ ...request, profile: "read-only" });
    assert.equal(
      await rig.root.git.text(["rev-parse", "HEAD"], { cwd: checkout.cwd }),
      request.headSha,
    );
    assert.equal(rig.tracker.active()[0]?.owner.id, "job-1");
    const tip = await rig.root.git.text(["rev-parse", "main"], { cwd: rig.origin.url });
    assert.equal(await checkout.contains(tip), true, "the branch starts at main");
    const other = await rig.requestFor();
    assert.equal(await checkout.contains(other.headSha), false, "a commit of another branch");
    assert.equal(await checkout.contains("--all"), false, "not a commit id");
    await checkout.release();
    await checkout.release();
    assert.deepEqual(rig.tracker.active(), []);

    await rig.origin.commit(request.branch, { "src/a.txt": "moved\n" }, "moved");
    await assert.rejects(ports.checkouts.acquire(request), HeadMovedError);
    assert.deepEqual(rig.tracker.active(), []);
    assert.equal(rig.pushCredentialCalls(), 0);
  });

  it("gives the planner the base branch at one commit, for an issue, and refuses one that moved", async () => {
    const ports = await rig.compose();
    const { pull, signal } = await rig.requestFor();
    const commit = await rig.root.git.text(["rev-parse", "main"], { cwd: rig.origin.url });
    const threadKey = formatIssueThreadKey("main", "4711", 12);
    const request = {
      ...{ repo: pull.ref.repo, threadKey, jobId: "job-9", branch: "main", commit, signal },
    };
    const checkout = await ports.baseCheckouts.acquire(request);
    assert.ok(checkout);
    const here = { cwd: checkout.cwd };
    assert.equal(await rig.root.git.text(["rev-parse", "HEAD"], here), commit);
    const [row] = rig.tracker.active();
    assert.deepEqual([row?.owner.id, checkout.workspaceId !== ""], ["job-9", true]);
    await checkout.release();
    assert.deepEqual(rig.tracker.active(), []);
    await rig.origin.commit("main", { "src/later.txt": "later\n" }, "later");
    assert.equal(await ports.baseCheckouts.acquire(request), null);
    assert.deepEqual(rig.tracker.active(), []);
    assert.equal(rig.pushCredentialCalls(), 0);
  });

  it("commits what the agent left, shows the diff, pushes, and measures claims at the pushed head", async () => {
    const ran: string[] = [];
    const ports = await rig.compose((claim) => {
      ran.push(claim.test ?? "");
      return Promise.resolve({ kind: "passed", testsRun: 1, failedBefore: true });
    });
    const request = await rig.requestFor();
    await rig.withFix(ports, request, async (checkout) => {
      const sha = await commitFiles(
        rig.root.git,
        checkout.cwd,
        { "test/a.test.ts": "one\n" },
        "agent commit",
      );
      const before = await checkout.observeClaim({ sha, test: "test/a.test.ts" });
      assert.equal(before.shaOnBranch, null, "nothing was pushed, so nothing can be said");
      await writeFile(path.join(checkout.cwd, "src", "left.txt"), "left behind\n");
      assert.equal(await checkout.commitLeftovers(), true);
      assert.equal(await checkout.commitLeftovers(), false, "nothing is left the second time");
      const diff = await checkout.pendingDiff();
      assert.match(diff, /\+left behind/u);
      assert.match(diff, /diff --git a\/test\/a\.test\.ts b\/test\/a\.test\.ts/u);

      const head = await checkout.head();
      const outcome = await checkout.push("send", await checkout.head());
      assert.equal(outcome.kind, "pushed");
      assert.equal(outcome.head, head, "the head is known before the push");
      assert.equal(await rig.remoteHead(request.branch), outcome.head);

      const named = { test: "test/a.test.ts", testName: "one" };
      const good = await checkout.observeClaim({ sha: sha.slice(0, 10), ...named });
      assert.deepEqual(good, {
        shaOnBranch: true,
        testExists: true,
        run: { kind: "passed", testsRun: 1, failedBefore: true },
      });
      const unnamed = await checkout.observeClaim({ sha, test: named.test });
      assert.deepEqual(unnamed.run, { kind: "not-run" }, "a file alone names no test");
      const missing = await checkout.observeClaim({ ...named, sha, test: "test/none.test.ts" });
      assert.equal(missing.testExists, false);
      const outside = await checkout.observeClaim({ sha, test: "../outside" });
      assert.equal(outside.testExists, null, "not a repository path: nothing is looked up");
      assert.equal((await checkout.observeClaim({ sha: "d".repeat(40) })).shaOnBranch, false);
      assert.deepEqual(ran, ["test/a.test.ts"], "only a test that exists is run");
    });
  });

  it("asks for a push credential inside push, every time, and never before", async () => {
    const ports = await rig.compose();
    await rig.withFix(ports, await rig.requestFor(), async (checkout) => {
      await commitFiles(rig.root.git, checkout.cwd, { "src/b.txt": "b\n" }, "agent commit");
      await checkout.commitLeftovers();
      await checkout.pendingDiff();
      assert.equal(rig.pushCredentialCalls(), 0);
      await checkout.push("send", await checkout.head());
      assert.equal(rig.pushCredentialCalls(), 1);
      await checkout.push("send", await checkout.head());
      assert.equal(rig.pushCredentialCalls(), 2);
    });
  });

  it("never sends a dry run, even when the repository is live, and asks for no credential", async () => {
    for (const at of ["shadow", "live"] as const) {
      rig.mode = at;
      const ports = await rig.compose();
      const request = await rig.requestFor();
      await rig.withFix(ports, request, async (checkout) => {
        const sha = await commitFiles(rig.root.git, checkout.cwd, { "src/c.txt": "c\n" }, "commit");
        assert.deepEqual(await checkout.push("dry-run", await checkout.head()), {
          kind: "would-push",
          head: sha,
          files: 1,
        });
        assert.equal((await checkout.observeClaim({ sha })).shaOnBranch, true);
      });
      assert.equal(await rig.remoteHead(request.branch), request.headSha);
      assert.equal(rig.pushCredentialCalls(), 0);
      assert.ok(
        !rig.exec.calls.some((call) => call.args.includes("push")),
        "git push is never run",
      );
    }
  });

  it("answers a mode that left live before the push as would-push", async () => {
    const ports = await rig.compose();
    const request = await rig.requestFor();
    await rig.withFix(ports, request, async (checkout) => {
      await commitFiles(rig.root.git, checkout.cwd, { "src/d.txt": "d\n" }, "commit");
      rig.mode = "shadow";
      assert.equal((await checkout.push("send", await checkout.head())).kind, "would-push");
    });
    assert.equal(await rig.remoteHead(request.branch), request.headSha);
  });

  it("says why nothing was pushed: no commit, a refused path, a moved head", async () => {
    const ports = await rig.compose();
    await rig.withFix(ports, await rig.requestFor(), async (checkout) => {
      assert.equal((await checkout.push("send", await checkout.head())).kind, "nothing-to-push");
      await commitFiles(rig.root.git, checkout.cwd, { ".github/x.yml": "x\n" }, "commit");
      const refused = await checkout.push("dry-run", await checkout.head());
      assert.deepEqual(refused, {
        kind: "refused",
        violations: [{ rule: "protected-path", action: "needs-human" }],
      });
    });
    const request = await rig.requestFor();
    await rig.withFix(ports, request, async (checkout) => {
      await commitFiles(rig.root.git, checkout.cwd, { "src/e.txt": "e\n" }, "commit");
      const moved = await rig.origin.commit(request.branch, { "src/a.txt": "theirs\n" }, "theirs");
      assert.deepEqual(await checkout.push("send", await checkout.head()), {
        kind: "head-moved",
        remoteHead: moved,
      });
    });
  });

  it("pushes a new case that a second commit moved out of an existing test", async () => {
    const file = "test/widgets.test.js";
    const before = 'test("adds", () => {\n  equal(add(1, 2), 3);\n});\n';
    const request = await rig.requestFor({ [file]: before });
    await rig.withFix(await rig.compose(), request, async (checkout) => {
      const inside = before.replace("});", "  equal(add(0, 0), 0);\n});");
      await commitFiles(
        rig.root.git,
        checkout.cwd,
        { [file]: inside, "src/a.txt": "fixed\n" },
        "fix",
      );
      assert.deepEqual(await checkout.push("send", await checkout.head()), {
        kind: "refused",
        violations: [{ rule: "test-expectation-changed", action: "needs-human" }],
      });
      const own = `${before}\ntest("adds zeros", () => {\n  equal(add(0, 0), 0);\n});\n`;
      await commitFiles(rig.root.git, checkout.cwd, { [file]: own }, "a test of its own");
      assert.equal((await checkout.push("send", await checkout.head())).kind, "pushed");
    });
  });

  it("pushes nothing when the commits together change nothing", async () => {
    const request = await rig.requestFor();
    await rig.withFix(await rig.compose(), request, async (checkout) => {
      const before = await readFile(path.join(checkout.cwd, "src", "a.txt"), "utf8");
      await commitFiles(rig.root.git, checkout.cwd, { "src/a.txt": "changed\n" }, "a change");
      await commitFiles(rig.root.git, checkout.cwd, { "src/a.txt": before }, "taken back");
      for (const mode of ["dry-run", "send"] as const) {
        assert.equal((await checkout.push(mode, await checkout.head())).kind, "nothing-to-push");
      }
      assert.equal(await rig.remoteHead(request.branch), request.headSha);
    });
  });

  it("refuses a head that is not the commit that was checked", async () => {
    const ports = await rig.compose();
    const request = await rig.requestFor();
    await rig.withFix(ports, request, async (checkout) => {
      const checked = await commitFiles(
        rig.root.git,
        checkout.cwd,
        { "src/f.txt": "f\n" },
        "commit",
      );
      await commitFiles(rig.root.git, checkout.cwd, { "src/f.txt": "late\n" }, "a late commit");
      for (const how of ["send", "dry-run"] as const) {
        assert.deepEqual(await checkout.push(how, checked), {
          kind: "refused",
          violations: [{ rule: "commit-changed", action: "refuse" }],
        });
      }
    });
    assert.equal(await rig.remoteHead(request.branch), request.headSha);
  });

  it("names a refused test helper and the test that imports it", async () => {
    const ports = await rig.compose();
    const seed = { "src/stub.js": "0;\n", "test/stub.test.js": 'import "../src/stub.js";\n' };
    await rig.withFix(ports, await rig.requestFor(seed), async (checkout) => {
      await commitFiles(rig.root.git, checkout.cwd, { "src/stub.js": "1;\n" }, "commit");
      const helper = {
        path: "src/stub.js",
        basis: "only-tests",
        data: true,
        importedBy: "test/stub.test.js",
      };
      assert.deepEqual(await checkout.push("dry-run", await checkout.head()), {
        kind: "refused",
        violations: [{ rule: "test-helper-changed", action: "needs-human", helper }],
      });
    });
  });

  it("reports a changed host git directory as tampered", async () => {
    const ports = await rig.compose();
    await rig.withFix(ports, await rig.requestFor(), async (checkout) => {
      const head = await checkout.head();
      const [job = ""] = await readdir(path.join(rig.roots.hostRoot, "jobs"));
      const config = path.join(rig.roots.hostRoot, "jobs", job, "git", "config");
      await rm(config);
      await writeFile(config, "[core]\n\tbare = false\n");
      assert.deepEqual(await checkout.push("send", head), { kind: "tampered" });
    });
  });

  it("keeps the work of an aborted job, bound to the head it was made on", async () => {
    const ports = await rig.compose();
    const controller = new AbortController();
    const request = { ...(await rig.requestFor()), signal: controller.signal };
    await rig.withFix(ports, request, async (checkout) => {
      assert.deepEqual(await checkout.preserve("no-push"), { kind: "nothing-to-save" });
      await writeFile(path.join(checkout.cwd, "src", "a.txt"), "half done\n");
      controller.abort();
      assert.equal((await checkout.preserve("no-push")).kind, "saved");
    });
    assert.equal(rig.saved[0]?.headSha, request.headSha);
    assert.equal(rig.saved[0]?.baseSha, request.headSha);
    assert.match(rig.saved[0]?.runId ?? "", /^job-1:/u);
    assert.match(Buffer.from(rig.saved[0]?.patch ?? []).toString("utf8"), /half done/u);
  });

  it("looks a cited file up in the commit the round began at, not among what the fixer just added", async () => {
    await rig.withFix(await rig.compose(), await rig.requestFor(), async (checkout) => {
      await commitFiles(rig.root.git, checkout.cwd, { "docs/new.md": "invented\n" }, "add a note");
      assert.equal(await checkout.sourceFile("src/a.txt"), "100644");
      assert.equal(await checkout.sourceFile("docs/new.md"), null);
      assert.equal(await checkout.sourceFile("src"), "040000");
      assert.equal(await checkout.sourceFile("../outside"), null);
    });
  });

  it("without a test runner a claim is never run, so it cannot be verified", async () => {
    const ports = await rig.compose();
    await rig.withFix(ports, await rig.requestFor(), async (checkout) => {
      const sha = await commitFiles(rig.root.git, checkout.cwd, { "src/f.txt": "f\n" }, "commit");
      await checkout.push("send", await checkout.head());
      assert.deepEqual((await checkout.observeClaim({ sha })).run, { kind: "not-run" });
    });
  });
});

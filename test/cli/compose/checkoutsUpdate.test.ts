import assert from "node:assert/strict";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";

import type { HostCommand } from "../../../src/cli/compose/hostCommands.js";
import type { CheckoutRequest } from "../../../src/pipeline/handlers/ports.js";
import type { ConflictCheckout } from "../../../src/pipeline/handlers/syncPorts.js";
import { commitFiles, TEST_IDENTITY } from "../../workspace/support/harness.js";
import { checkoutsRig } from "./checkouts.support.js";

describe("composeCheckouts", () => {
  const rig = checkoutsRig();

  describe("a fix that starts from the newest base", () => {
    /** A request at whose head the base has moved on, by files the push policy forbids to a fix. */
    const behind = async (files: Record<string, string>) => {
      const request = await rig.requestFor();
      const baseSha = await rig.origin.commit("main", files, "the base moves");
      return { request: { ...request, onNewestBase: true }, baseSha };
    };

    it("works on the host's merge and pushes the merge and the fix together, once", async () => {
      const name = "src/newer.txt";
      const { request, baseSha } = await behind({
        ".github/newer.yml": "on: push\n",
        [name]: "n\n",
      });
      await rig.withFix(await rig.compose(), request, async (checkout) => {
        assert.deepEqual(checkout.onBase, { kind: "merged", baseSha });
        assert.notEqual(checkout.start, request.headSha);
        assert.equal(await readFile(path.join(checkout.cwd, name), "utf8"), "n\n");
        assert.equal(
          await rig.remoteHead(request.branch),
          request.headSha,
          "nothing is pushed yet",
        );
        await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n", "utf8");
        await checkout.commitLeftovers();
        // Only the fix is shown, measured and judged, never what the base brought.
        const diff = await checkout.pendingDiff();
        assert.match(diff, /\+fixed/u);
        assert.doesNotMatch(diff, /newer/u);
        const head = await checkout.head();
        assert.deepEqual((await checkout.measure(head)).round.files, 1);
        // A base that moves on during the fix changes nothing about it.
        await rig.origin.commit("main", { "src/even-newer.txt": "e\n" }, "the base moves again");
        assert.deepEqual(await checkout.push("send", head), { kind: "pushed", head, files: 1 });
        assert.equal(await rig.remoteHead(request.branch), head);
        const line = ["rev-list", "--first-parent", "--parents", `${request.headSha}..${head}`];
        assert.deepEqual((await rig.root.git.text(line, { cwd: rig.origin.url })).split("\n"), [
          `${head} ${checkout.start}`,
          `${checkout.start} ${request.headSha} ${baseSha}`,
        ]);
      });
    });

    it("pushes a fix whose merge rebuilt a lockfile that both sides changed", async () => {
      const rebuild = `require("fs").writeFileSync("deps.lock", "rebuilt\\n");`;
      rig.locks = [{ lockfile: "deps.lock", command: [process.execPath, "-e", rebuild] }];
      const request = await rig.requestFor({ "deps.lock": "ours\n" });
      await rig.origin.commit("main", { "deps.lock": "theirs\n" }, "their lock");
      await rig.withFix(
        await rig.compose(),
        { ...request, onNewestBase: true },
        async (checkout) => {
          assert.equal(checkout.onBase?.kind, "merged");
          const lock = path.join(checkout.cwd, "deps.lock");
          assert.equal(await readFile(lock, "utf8"), "rebuilt\n");
          await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n", "utf8");
          await checkout.commitLeftovers();
          const head = await checkout.head();
          assert.deepEqual(await checkout.push("send", head), { kind: "pushed", head, files: 2 });
        },
      );
    });

    it("never pushes the merge alone", async () => {
      const { request } = await behind({ "src/alone.txt": "a\n" });
      await rig.withFix(await rig.compose(), request, async (checkout) => {
        const none = { kind: "nothing-to-push", head: request.headSha };
        assert.deepEqual(await checkout.push("dry-run", await checkout.head()), none);
        assert.deepEqual(await checkout.push("send", await checkout.head()), none);
        assert.equal(await rig.remoteHead(request.branch), request.headSha);
      });
    });

    it("never pushes the merge with commits that change nothing together", async () => {
      const { request } = await behind({ "src/undone.txt": "u\n" });
      await rig.withFix(await rig.compose(), request, async (checkout) => {
        const before = await readFile(path.join(checkout.cwd, "src", "a.txt"), "utf8");
        await commitFiles(rig.root.git, checkout.cwd, { "src/a.txt": "changed\n" }, "a change");
        await commitFiles(rig.root.git, checkout.cwd, { "src/a.txt": before }, "taken back");
        const head = await checkout.head();
        assert.notEqual(head, checkout.start);
        assert.equal((await checkout.push("send", head)).kind, "nothing-to-push");
        assert.equal(await rig.remoteHead(request.branch), request.headSha);
      });
    });

    it("pushes nothing over a commit that somebody pushed meanwhile", async () => {
      const { request } = await behind({ "src/meanwhile.txt": "m\n" });
      await rig.withFix(await rig.compose(), request, async (checkout) => {
        await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n", "utf8");
        await checkout.commitLeftovers();
        const theirs = await rig.origin.commit(
          request.branch,
          { "src/b.txt": "b\n" },
          "by a person",
        );
        const moved = { kind: "head-moved", remoteHead: theirs };
        assert.deepEqual(await checkout.push("send", await checkout.head()), moved);
        assert.equal(await rig.remoteHead(request.branch), theirs);
      });
    });

    it("says when the head has the base already, and when the two conflict", async () => {
      const current = { ...(await rig.requestFor()), onNewestBase: true };
      await rig.withFix(await rig.compose(), current, (checkout) => {
        assert.equal(checkout.onBase?.kind, "up-to-date");
        assert.equal(checkout.start, current.headSha);
        return Promise.resolve();
      });
      const { request, baseSha } = await behind({ "src/a.txt": "the base's line\n" });
      await rig.withFix(await rig.compose(), request, async (checkout) => {
        assert.deepEqual(checkout.onBase, { kind: "conflict", baseSha });
        assert.equal(checkout.start, request.headSha);
        assert.equal(await checkout.head(), request.headSha);
      });
    });
  });

  describe("a branch update", () => {
    const { signal } = new AbortController();
    /** The base gets a commit that would break every rule of the push policy if it were a fix. */
    const moveBase = (files: Record<string, string>): Promise<string> =>
      rig.origin.commit("main", files, "the base moves");
    const updating = async (
      request: CheckoutRequest,
      use: (checkout: ConflictCheckout) => Promise<void>,
    ): Promise<void> => {
      const checkout = await (await rig.compose()).syncCheckouts.acquire(request);
      assert.ok(!("movedTo" in checkout));
      try {
        await use(checkout);
      } finally {
        await checkout.release();
      }
      assert.deepEqual(rig.tracker.active(), []);
    };

    it("pushes one merge of the fetched tip, and does not judge what the base brought in", async () => {
      const request = await rig.requestFor();
      const baseSha = await moveBase({ ".github/base.yml": "on: push\n", "src/base.txt": "b\n" });
      await updating(request, async (checkout) => {
        const merged = await checkout.mergeBase(signal);
        assert.ok(merged.kind === "merged");
        assert.equal(merged.baseSha, baseSha);
        // A base that moves on now does not change what this commit is a merge of.
        await moveBase({ "src/later.txt": "later\n" });
        assert.deepEqual(await checkout.push("dry-run"), {
          kind: "would-push",
          head: merged.head,
          files: 0,
        });
        assert.equal(await rig.remoteHead(request.branch), request.headSha);
        assert.equal(rig.pushCredentialCalls(), 0);
        assert.deepEqual(await checkout.push("send"), {
          kind: "pushed",
          head: merged.head,
          files: 0,
        });
        assert.equal(await rig.remoteHead(request.branch), merged.head);
        const parents = ["rev-list", "--parents", "-n", "1", merged.head];
        assert.deepEqual(
          (await rig.root.git.text(parents, { cwd: rig.origin.url })).split(" ").slice(1),
          [request.headSha, baseSha],
        );
      });
    });

    it("reports a push the remote refuses for good as an answer, with the branch where it was", async () => {
      const request = await rig.requestFor();
      await moveBase({ "src/refused.txt": "r\n" });
      const hook = path.join(rig.origin.url, "hooks", "pre-receive");
      await mkdir(path.dirname(hook), { recursive: true });
      await writeFile(hook, "#!/bin/sh\necho no >&2\nexit 1\n", { mode: 0o755 });
      try {
        await updating(request, async (checkout) => {
          assert.equal((await checkout.mergeBase(signal)).kind, "merged");
          assert.deepEqual(await checkout.push("send"), {
            kind: "remote-refused",
            because: "branch-rules",
          });
        });
      } finally {
        await rm(hook);
      }
      assert.equal(await rig.remoteHead(request.branch), request.headSha);
    });

    /** Leaves the conflict of `src/a.txt` settled, and the merge commit made. */
    const settle = async (checkout: ConflictCheckout): Promise<string> => {
      assert.equal((await checkout.mergeBase(signal)).kind, "conflict");
      await checkout.openConflict();
      await writeFile(path.join(checkout.cwd, "src", "a.txt"), "both lines\n", "utf8");
      const done = await checkout.conclude(signal);
      assert.ok(done.kind === "merged");
      return done.head;
    };

    it("lets an agent settle a conflict, and commits and pushes it as the host", async () => {
      const request = await rig.requestFor();
      const baseSha = await moveBase({ "src/a.txt": "another line of the base\n" });
      await updating(request, async (checkout) => {
        await assert.rejects(async () => checkout.openConflict(), /not merged yet/u);
        assert.deepEqual(await checkout.mergeBase(signal), { kind: "conflict", baseSha });
        const { files } = await checkout.openConflict();
        assert.deepEqual(
          files.map((file) => file.path),
          ["src/a.txt"],
        );
        const left = { kind: "unresolved", reasons: ["markers-left"] };
        assert.deepEqual(await checkout.conclude(signal), left);
        await assert.rejects(checkout.push("send"), /no base merge/u);
        await writeFile(path.join(checkout.cwd, "src", "a.txt"), "both lines\n", "utf8");
        const done = await checkout.conclude(signal);
        assert.ok(done.kind === "merged");
        assert.deepEqual(done.untouched, []);
        const pushed = { kind: "pushed", head: done.head, files: 1 };
        assert.deepEqual(await checkout.push("send"), pushed);
        assert.equal(await rig.remoteHead(request.branch), done.head);
      });
    });

    it("keeps what the agent made of both sides after a dry run, and nothing else", async () => {
      const request = await rig.requestFor();
      await moveBase({ "src/a.txt": "a line of the base\n", "src/other.txt": "only the base\n" });
      rig.mode = "shadow";
      await updating(request, async (checkout) => {
        await settle(checkout);
        await assert.rejects(checkout.keepSettled(), /no dry run accepted/u);
        assert.equal((await checkout.push("dry-run")).kind, "would-push");
        assert.equal(await checkout.keepSettled(), "kept");
      });
      const [work, ...others] = rig.saved;
      assert.deepEqual(others, []);
      assert.match(work?.runId ?? "", /^conflict:job-1:/u);
      assert.equal(work?.baseSha, request.headSha);
      const patch = Buffer.from(work?.patch ?? []).toString("utf8");
      const both =
        /\n-<{7} [^]*\n-topic-\d+\n-={7}\n-a line of the base\n->{7} [^]*\n\+both lines\n/u;
      assert.match(patch, both);
      assert.doesNotMatch(patch, /only the base/u);
    });

    it("pushes no other commit than the one the host made", async () => {
      const request = await rig.requestFor();
      await moveBase({ "src/a.txt": "one more line of the base\n" });
      await updating(request, async (checkout) => {
        await settle(checkout);
        // Another commit with the same two parents.
        const at = { cwd: checkout.cwd, identity: TEST_IDENTITY };
        await writeFile(path.join(checkout.cwd, "src", "late.txt"), "late\n", "utf8");
        await rig.root.git.run(["add", "--all"], at);
        await rig.root.git.run(["commit", "--amend", "--no-edit", "--quiet"], at);
        assert.deepEqual(await checkout.push("send"), {
          kind: "refused",
          violations: [{ rule: "commit-changed", action: "refuse" }],
        });
      });
      assert.equal(await rig.remoteHead(request.branch), request.headSha);
    });

    it("tells a check the merge breaks from one that fails on the base branch too", async () => {
      const exits = (code: string): HostCommand => ({
        ...{ name: "reads", run: [process.execPath, "-e", code], timeoutMs: 60_000 },
      });
      const text = 'require("fs").readFileSync("src/a.txt", "utf8")';
      const request = await rig.requestFor();
      await moveBase({ "src/a.txt": "the last line of the base\n" });
      await updating(request, async (checkout) => {
        const head = await settle(checkout);
        const { signal } = request;
        assert.deepEqual(await checkout.runChecks(head, signal), { kind: "none" });
        rig.checks = [exits(`process.exit(${text} === "both lines\\n" ? 1 : 0)`)];
        assert.equal((await checkout.runChecks(head, signal)).kind, "failed");
        // It passes at the head before the merge, which says nothing about the base.
        rig.checks = [exits(`process.exit(${text}.startsWith("topic-") ? 0 : 1)`)];
        assert.deepEqual(await checkout.runChecks(head, signal), {
          ...{ kind: "not-the-fix", name: "reads" },
        });
      });
    });

    it("shows the checks of a settled conflict no credential of the worker", async () => {
      // They run code that an agent has just written.
      const planted = "planted-value-nobody-may-see";
      const names = ["DATABASE_URL", "HAIL_DATABASE_URL", "HAIL_WEBHOOK_SECRET"];
      names.push("HAIL_FORGE_TOKEN", "HAIL_APP_PRIVATE_KEY", "GH_TOKEN", "GITHUB_TOKEN");
      const seen = `Object.values(process.env).some((v) => v.includes("${planted}"))`;
      const named = `${JSON.stringify(names)}.some((name) => name in process.env)`;
      const run = [process.execPath, "-e", `process.exit(${seen} || ${named} ? 1 : 0)`];
      const request = await rig.requestFor();
      await moveBase({ "src/a.txt": "a line for the checks\n" });
      rig.workerEnv = {
        ...process.env,
        ...Object.fromEntries(names.map((name) => [name, planted])),
      };
      try {
        await updating(request, async (checkout) => {
          const head = await settle(checkout);
          rig.checks = [{ name: "looks", run, timeoutMs: 60_000 }];
          assert.deepEqual(await checkout.runChecks(head, request.signal), { kind: "passed" });
        });
      } finally {
        rig.workerEnv = process.env;
      }
    });

    it("pushes nothing after a conflict, without a merge, or when somebody pushed first", async () => {
      const request = await rig.requestFor();
      const baseSha = await moveBase({ "src/a.txt": "the base's own line\n" });
      await updating(request, async (checkout) => {
        assert.deepEqual(await checkout.mergeBase(signal), { kind: "conflict", baseSha });
        await assert.rejects(checkout.push("send"), /no base merge/u);
      });
      const other = await rig.requestFor();
      await moveBase({ "src/other.txt": "other\n" });
      await updating(other, async (checkout) => {
        assert.equal((await checkout.mergeBase(signal)).kind, "merged");
        const theirs = await rig.origin.commit(other.branch, { "src/t.txt": "t\n" }, "theirs");
        assert.deepEqual(await checkout.push("send"), { kind: "head-moved", remoteHead: theirs });
      });
      const moved = await (await rig.compose()).syncCheckouts.acquire(other);
      assert.deepEqual(moved, { movedTo: await rig.remoteHead(other.branch) });
      assert.deepEqual(rig.tracker.active(), []);
    });
  });
});

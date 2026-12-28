import assert from "node:assert/strict";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";

import type { NewPreservedWork, PreservedWorkEntry } from "../../../src/core/artifacts.js";
import type { ShadowChange, ShadowCommit } from "../../../src/core/shadowCommits.js";
import type { ForgeRegistry, PullRequest } from "../../../src/forge/types.js";
import { guardWrites } from "../../../src/forge/writeGuard.js";
import type { WriteMode } from "../../../src/forge/writeGuard.js";
import { composeCheckouts } from "../../../src/cli/compose/checkouts.js";
import type { CheckoutPorts, RunClaimedTest } from "../../../src/cli/compose/checkouts.js";
import type { FixCheckout } from "../../../src/pipeline/handlers/fixPorts.js";
import { createNodeProcessHost } from "../../../src/runners/process/nodeProcessHost.js";
import type { HostCommand } from "../../../src/cli/compose/hostCommands.js";
import { MemoryResourceTracker } from "../../fakes/resourceTracker.js";
import type { ConflictCheckout } from "../../../src/pipeline/handlers/syncPorts.js";
import type { CheckoutRequest } from "../../../src/pipeline/handlers/ports.js";
import { HeadMovedError } from "../../../src/workspace/types.js";
import type { LockfileRegeneration } from "../../../src/workspace/types.js";
import { FakeCodeHost } from "../../fakes/fakeCodeHost.js";
import { MemoryLogger } from "../../fakes/logger.js";
import type { Origin, TempRoot } from "../../workspace/support/harness.js";
import {
  commitFiles,
  makeOrigin,
  makeTempRoot,
  MemoryTracker,
  RecordingExec,
  systemClock,
  TEST_IDENTITY,
} from "../../workspace/support/harness.js";
import { TEST_POLICY } from "../../workspace/support/rig.js";

describe("composeCheckouts", () => {
  let root: TempRoot;
  let origin: Origin;
  let roots: { readonly workRoot: string; readonly hostRoot: string };
  let mode: WriteMode;
  let host: FakeCodeHost;
  let tracker: MemoryTracker;
  let saved: NewPreservedWork[];
  let kept: ShadowCommit[];
  let changes: (ShadowChange | null)[];
  let log: MemoryLogger;
  let exec: RecordingExec;
  const { signal } = new AbortController();
  /** The environment of the worker. */
  let workerEnv: NodeJS.ProcessEnv = process.env;
  /** What `checks.commands` holds in the test that runs. */
  let checks: readonly HostCommand[] = [];
  /** What `sync.lockfiles` holds in the test that runs. */
  let locks: readonly LockfileRegeneration[] = [];
  let branchNo = 0;

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    roots = { workRoot: path.join(root.dir, "work"), hostRoot: path.join(root.dir, "host") };
    await mkdir(roots.workRoot);
    await mkdir(roots.hostRoot);
  });
  beforeEach(() => {
    mode = "live";
    host = new FakeCodeHost();
    host.addRepo("octo-org/widgets");
    // The fake forge has no git server: its clone URL is the origin of the test.
    Object.assign(host.repo, { cloneUrl: () => origin.url });
    tracker = new MemoryTracker();
    saved = [];
    kept = [];
    changes = [];
    log = new MemoryLogger();
    exec = new RecordingExec();
    checks = [];
    locks = [];
  });
  after(async () => {
    assert.deepEqual(await readdir(path.join(roots.workRoot, "jobs")), []);
    await root.dispose();
  });

  const compose = async (runClaimedTest?: RunClaimedTest): Promise<CheckoutPorts> => {
    const guarded = guardWrites(host, () => mode, { log: new MemoryLogger() });
    const forges: Pick<ForgeRegistry, "get"> = { get: () => guarded };
    return composeCheckouts({
      ...roots,
      forges,
      tracker,
      artifacts: {
        save: (work): Promise<PreservedWorkEntry> => {
          saved.push(work);
          const { patch, ...rest } = work;
          const taken = { takenAt: null, takenBy: null };
          return Promise.resolve({ ...rest, ...taken, bytes: patch.length, sha256: "" });
        },
      },
      shadowCommits: {
        save: (_thread, commit, change) => {
          kept.push(commit);
          changes.push(change);
          return Promise.resolve();
        },
        read: (_thread, sha) =>
          Promise.resolve(kept.find((commit) => commit.headSha === sha) ?? null),
      },
      clock: systemClock,
      log,
      hostname: "host-a",
      hostEnv: workerEnv,
      identity: TEST_IDENTITY,
      sizeExclusionsFor: () => ({ lockfiles: [], excludedPaths: ["**/*.gen.txt"] }),
      pushPolicyFor: () => TEST_POLICY,
      lockfilesFor: () => locks,
      maxPatchBytes: 100_000,
      exec,
      fixChecks: {
        ...{ processHost: createNodeProcessHost(), platform: process.platform },
        tracker: new MemoryResourceTracker(),
        settingsFor: () => ({
          ...{ setup: [], commands: checks, maxOutputChars: 1_000, recheckMs: 600_000 },
          knownFailures: "push" as const,
        }),
      },
      ...(runClaimedTest === undefined ? {} : { runClaimedTest }),
    });
  };

  /** A pull request on a branch of its own, and the request for a checkout of its head. */
  const requestFor = async (
    more: Record<string, string> = {},
  ): Promise<CheckoutRequest & { readonly branch: string }> => {
    const branch = `topic-${String((branchNo += 1))}`;
    await origin.branch(branch, "main");
    const headSha = await origin.commit(branch, { "src/a.txt": `${branch}\n`, ...more }, "work");
    const pull: PullRequest = host.addPr({
      slug: "octo-org/widgets",
      headBranch: branch,
      headSha,
    });
    return {
      ...{ pull, headSha, branch, threadKey: "octo-org/widgets#7", jobId: "job-1" },
      ...{ profile: "workspace-write", signal: new AbortController().signal },
    };
  };
  const remoteHead = (branch: string): Promise<string> =>
    root.git.text(["rev-parse", `refs/heads/${branch}`], { cwd: origin.url });
  const pushCredentialCalls = (): number => host.callsTo("identity.pushCredentials").length;

  const withFix = async (
    ports: CheckoutPorts,
    request: CheckoutRequest,
    use: (checkout: FixCheckout) => Promise<void>,
  ): Promise<void> => {
    const checkout = await ports.fixCheckouts.acquire(request);
    try {
      await use(checkout);
    } finally {
      await checkout.release();
    }
    assert.deepEqual(tracker.active(), [], "both directories are gone from the ledger");
  };

  it("reads what the base did to the same files, from the remote and at that moment", async () => {
    const ports = await compose();
    const own = { "src/shared.txt": "ours\n", "db/10_ours.sql": "ours\n" };
    const request = await requestFor(own);
    const checkout = await ports.checkouts.acquire(request);
    try {
      const limits = { maxFiles: 20, maxLines: 200 };
      assert.equal(await checkout.baseChanges(limits), null);
      assert.deepEqual(await checkout.takenNames(), []);
      const baseTip = await origin.commit(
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
    mode = "shadow";
    const ports = await compose();
    const request = await requestFor();
    await withFix(ports, request, async (checkout) => {
      await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n");
      await checkout.commitLeftovers();
      await assert.rejects(checkout.keepCommit(), /no dry run/u);
      const outcome = await checkout.push("dry-run", await checkout.head());
      assert.equal(outcome.kind, "would-push");
      assert.equal(await checkout.keepCommit(), "kept");
      const [only] = kept;
      assert.deepEqual(
        [only?.headSha, only?.parentSha, only?.remoteSha],
        [outcome.head, request.headSha, request.headSha],
      );
      const [change] = changes;
      assert.deepEqual(change?.files, [{ path: "src/a.txt", added: 1, deleted: 1 }]);
      assert.match(new TextDecoder().decode(change.patch ?? undefined), /^\+fixed$/mu);
    });
    await withFix(ports, request, async (checkout) => {
      await writeFile(path.join(checkout.cwd, "hail.config.yaml"), "a: 1\n");
      await checkout.commitLeftovers();
      assert.equal((await checkout.push("dry-run", await checkout.head())).kind, "refused");
      await assert.rejects(checkout.keepCommit(), /no dry run/u);
    });
    assert.equal(kept.length, 1);
    assert.equal(await remoteHead(request.branch), request.headSha);
  });

  it("measures the round's commit alone and the pull request with it, without what the size limits leave out", async () => {
    mode = "shadow";
    const ports = await compose();
    // Lines of the pull request, not of the round.
    const request = await requestFor({ "src/long.txt": "line\n".repeat(50) });
    // The base branch moves on, which is no line of the round either.
    await origin.commit("main", { "src/base-lines.txt": "later\n".repeat(7) }, "base work");
    await withFix(ports, request, async (checkout) => {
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
    mode = "shadow";
    const request = await requestFor();
    const run = exec.run.bind(exec);
    exec.run = (spec) =>
      spec.args.some((arg) => arg.startsWith("--output="))
        ? Promise.reject(new TypeError())
        : run(spec);
    await withFix(await compose(), request, async (checkout) => {
      await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n");
      await checkout.commitLeftovers();
      const head = await checkout.head();
      await checkout.push("dry-run", head);
      assert.equal(await checkout.keepCommit(), "kept");
      assert.deepEqual([kept.length, changes], [1, [null]]);
      assert.deepEqual(
        log.events.filter(({ name }) => name === "fix.shadow-patch-missing"),
        [{ name: "fix.shadow-patch-missing", fields: { head, reason: "TypeError" } }],
      );
    });
  });

  it("checks out a kept commit with its own change, and no commit that is not whole", async () => {
    mode = "shadow";
    const ports = await compose();
    const request = await requestFor();
    let fixed = "";
    await withFix(ports, request, async (checkout) => {
      await writeFile(path.join(checkout.cwd, "src", "fix.txt"), "fixed\n");
      await checkout.commitLeftovers();
      assert.equal((await checkout.push("dry-run", await checkout.head())).kind, "would-push");
      fixed = await checkout.head();
      await checkout.keepCommit();
    });
    // The base moves on: its commits are not part of the change.
    await origin.commit("main", { "src/base.txt": "later\n" }, "base work");
    const review = { ...request, profile: "read-only" as const, commitSha: fixed };
    const opened = await ports.unpushedCheckouts.acquire(review);
    assert.ok(opened !== null);
    assert.equal(await readFile(path.join(opened.cwd, "src", "fix.txt"), "utf8"), "fixed\n");
    const at = { cwd: opened.cwd };
    assert.equal(await root.git.text(["rev-parse", "HEAD"], at), fixed);
    assert.equal(await root.git.text(["status", "--porcelain"], at), "");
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
    assert.deepEqual(tracker.active(), []);

    const [good] = kept;
    assert.ok(good);
    const other = { ...review, commitSha: "d".repeat(40) };
    assert.equal(await ports.unpushedCheckouts.acquire(other), null, "gone");
    kept = [{ ...good, bundle: good.bundle.slice(0, -40) }];
    assert.equal(await ports.unpushedCheckouts.acquire(review), null, "damaged");
    kept = [{ ...good, remoteSha: "d".repeat(40) }];
    assert.equal(await ports.unpushedCheckouts.acquire(review), null, "built on another head");
    assert.deepEqual(tracker.active(), []);
  });

  it("gives a review checkout at the exact head and refuses one that moved", async () => {
    const ports = await compose();
    const request = await requestFor();
    const checkout = await ports.checkouts.acquire({ ...request, profile: "read-only" });
    assert.equal(
      await root.git.text(["rev-parse", "HEAD"], { cwd: checkout.cwd }),
      request.headSha,
    );
    assert.equal(tracker.active()[0]?.owner.id, "job-1");
    const tip = await root.git.text(["rev-parse", "main"], { cwd: origin.url });
    assert.equal(await checkout.contains(tip), true, "the branch starts at main");
    const other = await requestFor();
    assert.equal(await checkout.contains(other.headSha), false, "a commit of another branch");
    assert.equal(await checkout.contains("--all"), false, "not a commit id");
    await checkout.release();
    await checkout.release();
    assert.deepEqual(tracker.active(), []);

    await origin.commit(request.branch, { "src/a.txt": "moved\n" }, "moved");
    await assert.rejects(ports.checkouts.acquire(request), HeadMovedError);
    assert.deepEqual(tracker.active(), []);
    assert.equal(pushCredentialCalls(), 0);
  });

  it("commits what the agent left, shows the diff, pushes, and measures claims at the pushed head", async () => {
    const ran: string[] = [];
    const ports = await compose((claim) => {
      ran.push(claim.test ?? "");
      return Promise.resolve({ kind: "passed", testsRun: 1, failedBefore: true });
    });
    const request = await requestFor();
    await withFix(ports, request, async (checkout) => {
      const sha = await commitFiles(
        root.git,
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
      assert.equal(await remoteHead(request.branch), outcome.head);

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
    const ports = await compose();
    await withFix(ports, await requestFor(), async (checkout) => {
      await commitFiles(root.git, checkout.cwd, { "src/b.txt": "b\n" }, "agent commit");
      await checkout.commitLeftovers();
      await checkout.pendingDiff();
      assert.equal(pushCredentialCalls(), 0);
      await checkout.push("send", await checkout.head());
      assert.equal(pushCredentialCalls(), 1);
      await checkout.push("send", await checkout.head());
      assert.equal(pushCredentialCalls(), 2);
    });
  });

  it("never sends a dry run, even when the repository is live, and asks for no credential", async () => {
    for (const at of ["shadow", "live"] as const) {
      mode = at;
      const ports = await compose();
      const request = await requestFor();
      await withFix(ports, request, async (checkout) => {
        const sha = await commitFiles(root.git, checkout.cwd, { "src/c.txt": "c\n" }, "commit");
        assert.deepEqual(await checkout.push("dry-run", await checkout.head()), {
          kind: "would-push",
          head: sha,
          files: 1,
        });
        assert.equal((await checkout.observeClaim({ sha })).shaOnBranch, true);
      });
      assert.equal(await remoteHead(request.branch), request.headSha);
      assert.equal(pushCredentialCalls(), 0);
      assert.ok(!exec.calls.some((call) => call.args.includes("push")), "git push is never run");
    }
  });

  it("answers a mode that left live before the push as would-push", async () => {
    const ports = await compose();
    const request = await requestFor();
    await withFix(ports, request, async (checkout) => {
      await commitFiles(root.git, checkout.cwd, { "src/d.txt": "d\n" }, "commit");
      mode = "shadow";
      assert.equal((await checkout.push("send", await checkout.head())).kind, "would-push");
    });
    assert.equal(await remoteHead(request.branch), request.headSha);
  });

  it("says why nothing was pushed: no commit, a refused path, a moved head", async () => {
    const ports = await compose();
    await withFix(ports, await requestFor(), async (checkout) => {
      assert.equal((await checkout.push("send", await checkout.head())).kind, "nothing-to-push");
      await commitFiles(root.git, checkout.cwd, { ".github/x.yml": "x\n" }, "commit");
      const refused = await checkout.push("dry-run", await checkout.head());
      assert.deepEqual(refused, {
        kind: "refused",
        violations: [{ rule: "protected-path", action: "needs-human" }],
      });
    });
    const request = await requestFor();
    await withFix(ports, request, async (checkout) => {
      await commitFiles(root.git, checkout.cwd, { "src/e.txt": "e\n" }, "commit");
      const moved = await origin.commit(request.branch, { "src/a.txt": "theirs\n" }, "theirs");
      assert.deepEqual(await checkout.push("send", await checkout.head()), {
        kind: "head-moved",
        remoteHead: moved,
      });
    });
  });

  it("pushes a new case that a second commit moved out of an existing test", async () => {
    const file = "test/widgets.test.js";
    const before = 'test("adds", () => {\n  equal(add(1, 2), 3);\n});\n';
    const request = await requestFor({ [file]: before });
    await withFix(await compose(), request, async (checkout) => {
      const inside = before.replace("});", "  equal(add(0, 0), 0);\n});");
      await commitFiles(root.git, checkout.cwd, { [file]: inside, "src/a.txt": "fixed\n" }, "fix");
      assert.deepEqual(await checkout.push("send", await checkout.head()), {
        kind: "refused",
        violations: [{ rule: "test-expectation-changed", action: "needs-human" }],
      });
      const own = `${before}\ntest("adds zeros", () => {\n  equal(add(0, 0), 0);\n});\n`;
      await commitFiles(root.git, checkout.cwd, { [file]: own }, "a test of its own");
      assert.equal((await checkout.push("send", await checkout.head())).kind, "pushed");
    });
  });

  it("pushes nothing when the commits together change nothing", async () => {
    const request = await requestFor();
    await withFix(await compose(), request, async (checkout) => {
      const before = await readFile(path.join(checkout.cwd, "src", "a.txt"), "utf8");
      await commitFiles(root.git, checkout.cwd, { "src/a.txt": "changed\n" }, "a change");
      await commitFiles(root.git, checkout.cwd, { "src/a.txt": before }, "taken back");
      for (const mode of ["dry-run", "send"] as const) {
        assert.equal((await checkout.push(mode, await checkout.head())).kind, "nothing-to-push");
      }
      assert.equal(await remoteHead(request.branch), request.headSha);
    });
  });

  describe("a fix that starts from the newest base", () => {
    /** A request at whose head the base has moved on, by files the push policy forbids to a fix. */
    const behind = async (files: Record<string, string>) => {
      const request = await requestFor();
      const baseSha = await origin.commit("main", files, "the base moves");
      return { request: { ...request, onNewestBase: true }, baseSha };
    };

    it("works on the host's merge and pushes the merge and the fix together, once", async () => {
      const name = "src/newer.txt";
      const { request, baseSha } = await behind({
        ".github/newer.yml": "on: push\n",
        [name]: "n\n",
      });
      await withFix(await compose(), request, async (checkout) => {
        assert.deepEqual(checkout.onBase, { kind: "merged", baseSha });
        assert.notEqual(checkout.start, request.headSha);
        assert.equal(await readFile(path.join(checkout.cwd, name), "utf8"), "n\n");
        assert.equal(await remoteHead(request.branch), request.headSha, "nothing is pushed yet");
        await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n", "utf8");
        await checkout.commitLeftovers();
        // Only the fix is shown, measured and judged, never what the base brought.
        const diff = await checkout.pendingDiff();
        assert.match(diff, /\+fixed/u);
        assert.doesNotMatch(diff, /newer/u);
        const head = await checkout.head();
        assert.deepEqual((await checkout.measure(head)).round.files, 1);
        // A base that moves on during the fix changes nothing about it.
        await origin.commit("main", { "src/even-newer.txt": "e\n" }, "the base moves again");
        assert.deepEqual(await checkout.push("send", head), { kind: "pushed", head, files: 1 });
        assert.equal(await remoteHead(request.branch), head);
        const line = ["rev-list", "--first-parent", "--parents", `${request.headSha}..${head}`];
        assert.deepEqual((await root.git.text(line, { cwd: origin.url })).split("\n"), [
          `${head} ${checkout.start}`,
          `${checkout.start} ${request.headSha} ${baseSha}`,
        ]);
      });
    });

    it("pushes a fix whose merge rebuilt a lockfile that both sides changed", async () => {
      const rebuild = `require("fs").writeFileSync("deps.lock", "rebuilt\\n");`;
      locks = [{ lockfile: "deps.lock", command: [process.execPath, "-e", rebuild] }];
      const request = await requestFor({ "deps.lock": "ours\n" });
      await origin.commit("main", { "deps.lock": "theirs\n" }, "their lock");
      await withFix(await compose(), { ...request, onNewestBase: true }, async (checkout) => {
        assert.equal(checkout.onBase?.kind, "merged");
        const lock = path.join(checkout.cwd, "deps.lock");
        assert.equal(await readFile(lock, "utf8"), "rebuilt\n");
        await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n", "utf8");
        await checkout.commitLeftovers();
        const head = await checkout.head();
        assert.deepEqual(await checkout.push("send", head), { kind: "pushed", head, files: 2 });
      });
    });

    it("never pushes the merge alone", async () => {
      const { request } = await behind({ "src/alone.txt": "a\n" });
      await withFix(await compose(), request, async (checkout) => {
        const none = { kind: "nothing-to-push", head: request.headSha };
        assert.deepEqual(await checkout.push("dry-run", await checkout.head()), none);
        assert.deepEqual(await checkout.push("send", await checkout.head()), none);
        assert.equal(await remoteHead(request.branch), request.headSha);
      });
    });

    it("never pushes the merge with commits that change nothing together", async () => {
      const { request } = await behind({ "src/undone.txt": "u\n" });
      await withFix(await compose(), request, async (checkout) => {
        const before = await readFile(path.join(checkout.cwd, "src", "a.txt"), "utf8");
        await commitFiles(root.git, checkout.cwd, { "src/a.txt": "changed\n" }, "a change");
        await commitFiles(root.git, checkout.cwd, { "src/a.txt": before }, "taken back");
        const head = await checkout.head();
        assert.notEqual(head, checkout.start);
        assert.equal((await checkout.push("send", head)).kind, "nothing-to-push");
        assert.equal(await remoteHead(request.branch), request.headSha);
      });
    });

    it("pushes nothing over a commit that somebody pushed meanwhile", async () => {
      const { request } = await behind({ "src/meanwhile.txt": "m\n" });
      await withFix(await compose(), request, async (checkout) => {
        await writeFile(path.join(checkout.cwd, "src", "a.txt"), "fixed\n", "utf8");
        await checkout.commitLeftovers();
        const theirs = await origin.commit(request.branch, { "src/b.txt": "b\n" }, "by a person");
        const moved = { kind: "head-moved", remoteHead: theirs };
        assert.deepEqual(await checkout.push("send", await checkout.head()), moved);
        assert.equal(await remoteHead(request.branch), theirs);
      });
    });

    it("says when the head has the base already, and when the two conflict", async () => {
      const current = { ...(await requestFor()), onNewestBase: true };
      await withFix(await compose(), current, (checkout) => {
        assert.equal(checkout.onBase?.kind, "up-to-date");
        assert.equal(checkout.start, current.headSha);
        return Promise.resolve();
      });
      const { request, baseSha } = await behind({ "src/a.txt": "the base's line\n" });
      await withFix(await compose(), request, async (checkout) => {
        assert.deepEqual(checkout.onBase, { kind: "conflict", baseSha });
        assert.equal(checkout.start, request.headSha);
        assert.equal(await checkout.head(), request.headSha);
      });
    });
  });

  describe("a branch update", () => {
    /** The base gets a commit that would break every rule of the push policy if it were a fix. */
    const moveBase = (files: Record<string, string>): Promise<string> =>
      origin.commit("main", files, "the base moves");
    const updating = async (
      request: CheckoutRequest,
      use: (checkout: ConflictCheckout) => Promise<void>,
    ): Promise<void> => {
      const checkout = await (await compose()).syncCheckouts.acquire(request);
      assert.ok(!("movedTo" in checkout));
      try {
        await use(checkout);
      } finally {
        await checkout.release();
      }
      assert.deepEqual(tracker.active(), []);
    };

    it("pushes one merge of the fetched tip, and does not judge what the base brought in", async () => {
      const request = await requestFor();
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
        assert.equal(await remoteHead(request.branch), request.headSha);
        assert.equal(pushCredentialCalls(), 0);
        assert.deepEqual(await checkout.push("send"), {
          kind: "pushed",
          head: merged.head,
          files: 0,
        });
        assert.equal(await remoteHead(request.branch), merged.head);
        const parents = ["rev-list", "--parents", "-n", "1", merged.head];
        assert.deepEqual((await root.git.text(parents, { cwd: origin.url })).split(" ").slice(1), [
          request.headSha,
          baseSha,
        ]);
      });
    });

    it("reports a push the remote refuses for good as an answer, with the branch where it was", async () => {
      const request = await requestFor();
      await moveBase({ "src/refused.txt": "r\n" });
      const hook = path.join(origin.url, "hooks", "pre-receive");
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
      assert.equal(await remoteHead(request.branch), request.headSha);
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
      const request = await requestFor();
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
        assert.equal(await remoteHead(request.branch), done.head);
      });
    });

    it("keeps what the agent made of both sides after a dry run, and nothing else", async () => {
      const request = await requestFor();
      await moveBase({ "src/a.txt": "a line of the base\n", "src/other.txt": "only the base\n" });
      mode = "shadow";
      await updating(request, async (checkout) => {
        await settle(checkout);
        await assert.rejects(checkout.keepSettled(), /no dry run accepted/u);
        assert.equal((await checkout.push("dry-run")).kind, "would-push");
        assert.equal(await checkout.keepSettled(), "kept");
      });
      const [work, ...others] = saved;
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
      const request = await requestFor();
      await moveBase({ "src/a.txt": "one more line of the base\n" });
      await updating(request, async (checkout) => {
        await settle(checkout);
        // Another commit with the same two parents.
        const at = { cwd: checkout.cwd, identity: TEST_IDENTITY };
        await writeFile(path.join(checkout.cwd, "src", "late.txt"), "late\n", "utf8");
        await root.git.run(["add", "--all"], at);
        await root.git.run(["commit", "--amend", "--no-edit", "--quiet"], at);
        assert.deepEqual(await checkout.push("send"), {
          kind: "refused",
          violations: [{ rule: "commit-changed", action: "refuse" }],
        });
      });
      assert.equal(await remoteHead(request.branch), request.headSha);
    });

    it("tells a check the merge breaks from one that fails on the base branch too", async () => {
      const exits = (code: string): HostCommand => ({
        ...{ name: "reads", run: [process.execPath, "-e", code], timeoutMs: 60_000 },
      });
      const text = 'require("fs").readFileSync("src/a.txt", "utf8")';
      const request = await requestFor();
      await moveBase({ "src/a.txt": "the last line of the base\n" });
      await updating(request, async (checkout) => {
        const head = await settle(checkout);
        const { signal } = request;
        assert.deepEqual(await checkout.runChecks(head, signal), { kind: "none" });
        checks = [exits(`process.exit(${text} === "both lines\\n" ? 1 : 0)`)];
        assert.equal((await checkout.runChecks(head, signal)).kind, "failed");
        // It passes at the head before the merge, which says nothing about the base.
        checks = [exits(`process.exit(${text}.startsWith("topic-") ? 0 : 1)`)];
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
      const request = await requestFor();
      await moveBase({ "src/a.txt": "a line for the checks\n" });
      workerEnv = { ...process.env, ...Object.fromEntries(names.map((name) => [name, planted])) };
      try {
        await updating(request, async (checkout) => {
          const head = await settle(checkout);
          checks = [{ name: "looks", run, timeoutMs: 60_000 }];
          assert.deepEqual(await checkout.runChecks(head, request.signal), { kind: "passed" });
        });
      } finally {
        workerEnv = process.env;
      }
    });

    it("pushes nothing after a conflict, without a merge, or when somebody pushed first", async () => {
      const request = await requestFor();
      const baseSha = await moveBase({ "src/a.txt": "the base's own line\n" });
      await updating(request, async (checkout) => {
        assert.deepEqual(await checkout.mergeBase(signal), { kind: "conflict", baseSha });
        await assert.rejects(checkout.push("send"), /no base merge/u);
      });
      const other = await requestFor();
      await moveBase({ "src/other.txt": "other\n" });
      await updating(other, async (checkout) => {
        assert.equal((await checkout.mergeBase(signal)).kind, "merged");
        const theirs = await origin.commit(other.branch, { "src/t.txt": "t\n" }, "theirs");
        assert.deepEqual(await checkout.push("send"), { kind: "head-moved", remoteHead: theirs });
      });
      const moved = await (await compose()).syncCheckouts.acquire(other);
      assert.deepEqual(moved, { movedTo: await remoteHead(other.branch) });
      assert.deepEqual(tracker.active(), []);
    });
  });

  it("refuses a head that is not the commit that was checked", async () => {
    const ports = await compose();
    const request = await requestFor();
    await withFix(ports, request, async (checkout) => {
      const checked = await commitFiles(root.git, checkout.cwd, { "src/f.txt": "f\n" }, "commit");
      await commitFiles(root.git, checkout.cwd, { "src/f.txt": "late\n" }, "a late commit");
      for (const how of ["send", "dry-run"] as const) {
        assert.deepEqual(await checkout.push(how, checked), {
          kind: "refused",
          violations: [{ rule: "commit-changed", action: "refuse" }],
        });
      }
    });
    assert.equal(await remoteHead(request.branch), request.headSha);
  });

  it("names a refused test helper and the test that imports it", async () => {
    const ports = await compose();
    const seed = { "src/stub.js": "0;\n", "test/stub.test.js": 'import "../src/stub.js";\n' };
    await withFix(ports, await requestFor(seed), async (checkout) => {
      await commitFiles(root.git, checkout.cwd, { "src/stub.js": "1;\n" }, "commit");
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
    const ports = await compose();
    await withFix(ports, await requestFor(), async (checkout) => {
      const head = await checkout.head();
      const [job = ""] = await readdir(path.join(roots.hostRoot, "jobs"));
      const config = path.join(roots.hostRoot, "jobs", job, "git", "config");
      await rm(config);
      await writeFile(config, "[core]\n\tbare = false\n");
      assert.deepEqual(await checkout.push("send", head), { kind: "tampered" });
    });
  });

  it("keeps the work of an aborted job, bound to the head it was made on", async () => {
    const ports = await compose();
    const controller = new AbortController();
    const request = { ...(await requestFor()), signal: controller.signal };
    await withFix(ports, request, async (checkout) => {
      assert.deepEqual(await checkout.preserve("no-push"), { kind: "nothing-to-save" });
      await writeFile(path.join(checkout.cwd, "src", "a.txt"), "half done\n");
      controller.abort();
      assert.equal((await checkout.preserve("no-push")).kind, "saved");
    });
    assert.equal(saved[0]?.headSha, request.headSha);
    assert.equal(saved[0]?.baseSha, request.headSha);
    assert.match(saved[0]?.runId ?? "", /^job-1:/u);
    assert.match(Buffer.from(saved[0]?.patch ?? []).toString("utf8"), /half done/u);
  });

  it("looks a cited file up in the commit the round began at, not among what the fixer just added", async () => {
    await withFix(await compose(), await requestFor(), async (checkout) => {
      await commitFiles(root.git, checkout.cwd, { "docs/new.md": "invented\n" }, "add a note");
      assert.equal(await checkout.sourceFile("src/a.txt"), "100644");
      assert.equal(await checkout.sourceFile("docs/new.md"), null);
      assert.equal(await checkout.sourceFile("src"), "040000");
      assert.equal(await checkout.sourceFile("../outside"), null);
    });
  });

  it("without a test runner a claim is never run, so it cannot be verified", async () => {
    const ports = await compose();
    await withFix(ports, await requestFor(), async (checkout) => {
      const sha = await commitFiles(root.git, checkout.cwd, { "src/f.txt": "f\n" }, "commit");
      await checkout.push("send", await checkout.head());
      assert.deepEqual((await checkout.observeClaim({ sha })).run, { kind: "not-run" });
    });
  });
});

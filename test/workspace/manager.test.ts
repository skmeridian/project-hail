import assert from "node:assert/strict";
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { after, before, describe, it } from "node:test";

import { CHECKOUT_OF } from "../../src/core/types.js";
import { MirrorCache } from "../../src/workspace/cache.js";
import { KeyedLock } from "../../src/workspace/lock.js";
import { ensureAgentDirectory, GitWorkspaceManager } from "../../src/workspace/manager.js";
import { isInside, resolveWorkRoot } from "../../src/workspace/paths.js";
import { pathExists } from "../../src/workspace/remove.js";
import type { WorkspacePolicy, WorkspaceRequest } from "../../src/workspace/types.js";
import { HeadMovedError } from "../../src/workspace/types.js";
import { MemoryLogger } from "../fakes/logger.js";
import type { Origin, TempRoot } from "./support/harness.js";
import {
  makeOrigin,
  makeTempRoot,
  memoryAdvisory,
  MemoryTracker,
  systemClock,
} from "./support/harness.js";

const REPO = { forgeId: "main", slug: "octo-org/widgets" };

interface Rig {
  readonly manager: GitWorkspaceManager;
  readonly cache: MirrorCache;
  readonly tracker: MemoryTracker;
  readonly log: MemoryLogger;
  readonly workRoot: string;
  readonly hostRoot: string;
}

async function makeRig(
  root: TempRoot,
  name: string,
  policy: WorkspacePolicy,
  cacheEnabled: boolean,
  openAgentTree?: (directory: string) => Promise<void>,
): Promise<Rig> {
  const workRoot = path.join(root.dir, name);
  const hostRoot = path.join(root.dir, `${name}-host`);
  await mkdir(workRoot);
  await mkdir(hostRoot);
  const layout = await resolveWorkRoot(workRoot, hostRoot);
  const tracker = new MemoryTracker();
  const log = new MemoryLogger();
  const lock = new KeyedLock(memoryAdvisory());
  const shared = { git: root.git, layout, lock, tracker, clock: systemClock, log, host: "host-a" };
  const cache = new MirrorCache({
    ...shared,
    policy: { enabled: cacheEnabled, maxAgeMs: 0, ttlMs: 3_600_000 },
  });
  const manager = new GitWorkspaceManager({
    ...shared,
    cache,
    policy,
    ...(openAgentTree === undefined ? {} : { openAgentTree }),
  });
  return { manager, cache, tracker, log, workRoot, hostRoot };
}

/** Entries under a directory of the work root; empty when the directory does not exist. */
async function listing(workRoot: string, sub: string): Promise<string[]> {
  return readdir(path.join(workRoot, sub)).catch(() => []);
}

describe("resolveWorkRoot", () => {
  it("refuses a host root that is the work root, inside it, or around it", async () => {
    const root = await makeTempRoot();
    try {
      const work = path.join(root.dir, "work");
      await mkdir(path.join(work, "nested"), { recursive: true });
      await assert.rejects(resolveWorkRoot(work, work), TypeError);
      await assert.rejects(resolveWorkRoot(work, path.join(work, "nested")), TypeError);
      await assert.rejects(resolveWorkRoot(path.join(work, "nested"), work), TypeError);
      await assert.rejects(resolveWorkRoot(path.join(work, "nested"), root.dir), TypeError);
    } finally {
      await root.dispose();
    }
  });
});

describe("GitWorkspaceManager", () => {
  let root: TempRoot;
  let origin: Origin;
  let mainSha: string;
  let topicSha: string;

  const request = (overrides: Partial<WorkspaceRequest> = {}): WorkspaceRequest => ({
    repo: REPO,
    threadKey: "octo-org/widgets#7",
    owner: { kind: "job", id: "job-1" },
    remoteUrl: origin.url,
    branch: "topic",
    headSha: topicSha,
    ...overrides,
  });

  before(async () => {
    root = await makeTempRoot();
    origin = await makeOrigin(root);
    mainSha = await root.git.text(["rev-parse", "main"], { cwd: origin.seed });
    await origin.branch("topic", "main");
    topicSha = await origin.commit("topic", { "src/widget.txt": "v1\n" }, "add a widget");
  });

  // Only a checkout shared with an account of the agents' own has it, and that is Linux only.
  const linuxOnly = { skip: process.platform !== "linux" };
  it("replaces a linked home without changing the host directory mode", linuxOnly, async () => {
    const parent = path.join(root.dir, "link-guard");
    const home = path.join(parent, "home");
    const hostTarget = path.join(root.dir, "protected-host-directory");
    await mkdir(parent, { recursive: true });
    await mkdir(hostTarget, { recursive: true });
    await chmod(hostTarget, 0o0711);
    await symlink(hostTarget, home);
    await ensureAgentDirectory(home, parent);
    assert.equal((await lstat(home)).isDirectory(), true);
    assert.equal((await lstat(home)).isSymbolicLink(), false);
    assert.equal((await lstat(home)).mode & 0o7777, 0o2770);
    assert.equal((await lstat(hostTarget)).mode & 0o7777, 0o0711);
    await rm(parent, { recursive: true, force: true });
    await rm(hostTarget, { recursive: true, force: true });
  });
  after(async () => {
    await root.dispose();
  });

  it("registers before creating, checks out the exact head, and removes everything on release", async () => {
    const rig = await makeRig(root, "eph", { mode: "ephemeral" }, false);
    let existedAtRegistration: boolean | undefined;
    rig.tracker.onRegister = async (resource) => {
      existedAtRegistration = await pathExists(resource.locator);
    };
    const seen = await rig.manager.withWorkspace(request(), async (workspace) => {
      assert.equal(await root.git.text(["rev-parse", "HEAD"], { cwd: workspace.path }), topicSha);
      assert.equal(
        await root.git.text(["symbolic-ref", "--short", "HEAD"], { cwd: workspace.path }),
        "topic",
      );
      assert.equal(await readFile(path.join(workspace.path, "src", "widget.txt"), "utf8"), "v1\n");
      // The host's git directory is outside the working tree; the agent gets its own repository.
      assert.equal(path.relative(workspace.agentDir, workspace.gitDir).startsWith(".."), true);
      // It is under the host root, which is outside the work root, and has its own ledger row.
      assert.equal(isInside(rig.hostRoot, workspace.gitDir), true);
      assert.equal(isInside(rig.workRoot, workspace.hostDir), false);
      assert.deepEqual(
        rig.tracker
          .active()
          .map((entry) => entry.locator)
          .sort(),
        [workspace.agentDir, workspace.hostDir].sort(),
      );
      assert.equal(path.relative(workspace.agentDir, workspace.path), "repo");
      assert.equal(await pathExists(path.join(workspace.path, ".git", "HEAD")), true);
      assert.equal(
        (await root.git.run(["status", "--porcelain"], { cwd: workspace.path })).stdout,
        "",
      );
      assert.equal(await pathExists(workspace.homeDir), true);
      assert.equal(await pathExists(workspace.tempDir), true);
      const row = rig.tracker.records.get(workspace.resourceId);
      assert.equal(row?.kind, "workspace");
      assert.equal(row?.locator, workspace.agentDir);
      assert.deepEqual(row?.owner, { kind: "job", id: "job-1" });
      return workspace;
    });
    assert.equal(existedAtRegistration, false);
    assert.equal(seen.reused, false);
    assert.equal(seen.fromCache, false);
    assert.deepEqual(await listing(rig.workRoot, "jobs"), []);
    assert.deepEqual(await listing(rig.hostRoot, "jobs"), []);
    assert.deepEqual(rig.tracker.active(), []);
    assert.deepEqual(rig.log.names(), ["workspace.acquired", "workspace.released"]);
  });

  it("removes the workspace when the job throws", async () => {
    const rig = await makeRig(root, "eph-throw", { mode: "ephemeral" }, false);
    await assert.rejects(
      rig.manager.withWorkspace(request(), () => Promise.reject(new Error("job failed"))),
      /job failed/u,
    );
    assert.deepEqual(await listing(rig.workRoot, "jobs"), []);
    assert.deepEqual(rig.tracker.active(), []);
  });

  it("refuses a head that is not the requested commit and leaves nothing behind", async () => {
    const rig = await makeRig(root, "eph-moved", { mode: "ephemeral" }, false);
    await assert.rejects(rig.manager.acquire(request({ headSha: mainSha })), (error: unknown) => {
      assert.ok(error instanceof HeadMovedError);
      assert.equal(error.retryClass, "superseded");
      assert.equal(error.expected, mainSha);
      assert.equal(error.actual, topicSha);
      return true;
    });
    await assert.rejects(
      rig.manager.acquire(request({ branch: "gone" })),
      (error: unknown) => error instanceof HeadMovedError && error.actual === null,
    );
    assert.deepEqual(await listing(rig.workRoot, "jobs"), []);
    assert.deepEqual(rig.tracker.active(), []);
  });

  it("does not mistake an unreachable remote for a moved head", async () => {
    const rig = await makeRig(root, "eph-down", { mode: "ephemeral" }, false);
    await assert.rejects(
      rig.manager.acquire(request({ remoteUrl: path.join(root.dir, "no-such-remote.git") })),
      { name: "GitError", retryClass: "transient" },
    );
    assert.deepEqual(await listing(rig.workRoot, "jobs"), []);
    assert.deepEqual(rig.tracker.active(), []);
  });

  it("rejects unsafe names before anything is registered or created", async () => {
    const rig = await makeRig(root, "eph-unsafe", { mode: "ephemeral" }, false);
    for (const bad of [
      request({ branch: "--upload-pack=touch x" }),
      request({ headSha: "HEAD" }),
      request({ headRef: "+refs/heads/*:refs/heads/*" }),
      request({ remoteUrl: "--config=core.pager=x" }),
    ]) {
      await assert.rejects(rig.manager.acquire(bad), TypeError);
    }
    assert.equal(rig.tracker.records.size, 0);
    assert.deepEqual(await listing(rig.workRoot, "jobs"), []);
  });

  it("fetches a head that lives on a pull request ref", async () => {
    const rig = await makeRig(root, "eph-ref", { mode: "ephemeral" }, false);
    await root.git.run(["push", "--quiet", "origin", `${topicSha}:refs/pull/7/head`], {
      cwd: origin.seed,
    });
    await rig.manager.withWorkspace(
      request({ branch: "contributor-topic", headRef: "refs/pull/7/head" }),
      async (workspace) => {
        assert.equal(await root.git.text(["rev-parse", "HEAD"], { cwd: workspace.path }), topicSha);
      },
    );
    assert.deepEqual(rig.tracker.active(), []);
  });

  it("builds later workspaces from the shared mirror without borrowing its objects", async () => {
    const rig = await makeRig(root, "cached", { mode: "ephemeral" }, true);
    await rig.manager.withWorkspace(request(), async (workspace) => {
      assert.equal(workspace.fromCache, true);
      assert.equal(await root.git.text(["rev-parse", "HEAD"], { cwd: workspace.path }), topicSha);
      // No alternates file: removing the mirror can never corrupt this checkout.
      const alternates = path.join(workspace.gitDir, "objects", "info", "alternates");
      assert.equal(await pathExists(alternates), false);
      // Nothing in the host's git directory names another repository.
      const config = await readFile(path.join(workspace.gitDir, "config"), "utf8");
      assert.equal(config.includes("remote"), false);
    });
    // The workspace is gone; the mirror stays, registered with a time-to-live.
    assert.deepEqual(await listing(rig.workRoot, "jobs"), []);
    const mirrors = rig.tracker.active();
    assert.equal(mirrors.length, 1);
    assert.equal(mirrors[0]?.kind, "cache");
    assert.equal(mirrors[0]?.locator, rig.cache.mirrorPath(REPO));
    const firstExpiry = mirrors[0]?.expiresAt;
    assert.ok(firstExpiry instanceof Date);

    // A second job reuses the same mirror and ledger row, and extends it.
    await new Promise((resolve) => setTimeout(resolve, 5));
    await rig.manager.withWorkspace(request({ owner: { kind: "job", id: "job-2" } }), () =>
      Promise.resolve(),
    );
    const after = rig.tracker.active();
    assert.equal(after.length, 1);
    assert.equal(after[0]?.id, mirrors[0]?.id);
    assert.ok((after[0]?.expiresAt?.getTime() ?? 0) > firstExpiry.getTime());
  });

  it("falls back to a direct fetch when the mirror cannot be used", async () => {
    const rig = await makeRig(root, "cache-broken", { mode: "ephemeral" }, true);
    // A file where the cache directory should be makes every mirror step fail.
    await writeFile(path.join(rig.hostRoot, "cache"), "in the way", "utf8");
    await rig.manager.withWorkspace(request(), async (workspace) => {
      assert.equal(workspace.fromCache, false);
      assert.equal(await root.git.text(["rev-parse", "HEAD"], { cwd: workspace.path }), topicSha);
    });
    assert.ok(rig.log.names().includes("workspace.cache.unusable"));
    assert.deepEqual(await listing(rig.workRoot, "jobs"), []);
  });

  it("prunes mirrors down to the configured bounds and releases their rows", async () => {
    const rig = await makeRig(root, "prune", { mode: "ephemeral" }, true);
    const other = { forgeId: "main", slug: "octo-org/gadgets" };
    await rig.manager.withWorkspace(request(), () => Promise.resolve());
    await new Promise((resolve) => setTimeout(resolve, 20));
    await rig.manager.withWorkspace(request({ repo: other }), () => Promise.resolve());
    assert.equal(rig.tracker.active().length, 2);

    const removed = await rig.cache.prune({ maxEntries: 1 });
    assert.deepEqual(
      removed.map((entry) => entry.path),
      [rig.cache.mirrorPath(REPO)], // the least recently used one
    );
    assert.ok((removed[0]?.bytes ?? 0) > 0);
    assert.deepEqual(
      rig.tracker.active().map((row) => row.locator),
      [rig.cache.mirrorPath(other)],
    );
    assert.equal((await rig.cache.prune({ maxBytes: 0 })).length, 1);
    assert.deepEqual(await listing(rig.hostRoot, "cache"), []);
    assert.deepEqual(rig.tracker.active(), []);
  });

  it("keeps one checkout per thread only when asked, cleans it, and extends its time-to-live", async () => {
    const rig = await makeRig(root, "kept", { mode: "per-thread", ttlMs: 60_000 }, false);
    const first = await rig.manager.acquire(request());
    assert.equal(first.workspace.reused, false);
    const row = rig.tracker.records.get(first.workspace.resourceId);
    assert.deepEqual(row?.owner, { kind: "thread", id: "octo-org/widgets#7" });
    assert.ok(row?.expiresAt instanceof Date);
    // Leave a mess: an edit, a stray file and a stale lock from a killed git.
    await writeFile(path.join(first.workspace.path, "src", "widget.txt"), "edited\n", "utf8");
    await writeFile(path.join(first.workspace.path, "stray.txt"), "left over\n", "utf8");
    const staleLock = path.join(first.workspace.gitDir, "index.lock");
    await writeFile(staleLock, "", "utf8");
    const longAgo = new Date(Date.now() - 3_600_000);
    await utimes(staleLock, longAgo, longAgo);
    await first.release();
    await first.release(); // idempotent

    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await rig.manager.acquire(request({ owner: { kind: "job", id: "job-2" } }));
    try {
      assert.equal(second.workspace.reused, true);
      assert.equal(second.workspace.resourceId, first.workspace.resourceId);
      assert.equal(second.workspace.path, first.workspace.path);
      assert.equal(
        await readFile(path.join(second.workspace.path, "src", "widget.txt"), "utf8"),
        "v1\n",
      );
      assert.equal(await pathExists(path.join(second.workspace.path, "stray.txt")), false);
      const extended = rig.tracker.records.get(second.workspace.resourceId)?.expiresAt;
      assert.ok((extended?.getTime() ?? 0) > (row.expiresAt?.getTime() ?? 0));
    } finally {
      await second.release();
    }
    // One row for the agent's directory and one for the host's.
    assert.equal(rig.tracker.active().length, 2);
    assert.deepEqual(await listing(rig.workRoot, "jobs"), []);
  });

  it("leaves a checkout with a process in it to the janitor", async () => {
    const rig = await makeRig(root, "eph-left", { mode: "ephemeral" }, false);
    const lease = await rig.manager.acquire(request());
    await lease.release({ processLeft: true });
    await lease.release(); // the first call counts
    assert.equal(await pathExists(lease.workspace.path), true);
    const rows = rig.tracker.active();
    // The janitor removes the host's half after the agent's, and that one after its processes.
    const [host, agent, ...others] = rows;
    assert.equal(agent?.id, lease.workspace.resourceId);
    assert.deepEqual([host?.dependsOn, agent.dependsOn, others], [undefined, host?.id, []]);
    // What the limit per pull request counts: one row, its time up, under the pull request's key.
    assert.deepEqual(
      rows.map(({ meta }) => meta?.[CHECKOUT_OF]),
      [undefined, "octo-org/widgets#7"],
    );
    assert.ok(rows.every(({ expiresAt }) => (expiresAt?.getTime() ?? Infinity) <= Date.now()));
  });

  it("leaves the checkout of one job to the janitor when that job says so", async () => {
    const rig = await makeRig(root, "eph-with-left", { mode: "ephemeral" }, false);
    const tree = await rig.manager.withWorkspace(request(), (workspace, leave) => {
      leave();
      return Promise.resolve(workspace.path);
    });
    assert.equal(await pathExists(tree), true);
    const rows = rig.tracker.active();
    assert.equal(rows.length, 2);
  });

  it("gives no later job a kept checkout that a process was left in", async () => {
    const rig = await makeRig(root, "kept-left", { mode: "per-thread", ttlMs: 60_000 }, false);
    const first = await rig.manager.acquire(request());
    const { agentDir, hostDir, path: tree } = first.workspace;
    await first.release({ processLeft: true });
    const rows = rig.tracker.active();
    assert.equal(rows.length, 2);
    assert.equal(rows[1]?.dependsOn, rows[0]?.id);
    for (const { expiresAt } of rows) {
      assert.ok((expiresAt?.getTime() ?? Infinity) <= Date.now(), "the janitor need not wait");
    }

    const next = async (): Promise<string> => {
      const lease = await rig.manager.acquire(request({ owner: { kind: "job", id: "job-2" } }));
      await lease.release();
      return lease.workspace.path;
    };
    await writeFile(path.join(tree, "late.txt"), "written by the process\n", "utf8");
    assert.notEqual(await next(), tree);
    assert.equal(await pathExists(path.join(tree, "late.txt")), true, "nothing was cleaned");
    // The janitor removes one half after the other.
    await rm(hostDir, { recursive: true });
    assert.notEqual(await next(), tree);
    assert.equal(await pathExists(path.join(tree, "late.txt")), true);
    await rm(agentDir, { recursive: true });
    for (const { id } of rows) await rig.tracker.release(id);
    assert.equal(await next(), tree);
  });

  it("sees a process in a kept checkout from the ledger alone, and lets the next job go on", async () => {
    const rig = await makeRig(root, "kept-unmarked", { mode: "per-thread", ttlMs: 60_000 }, false);
    const first = await rig.manager.acquire(request());
    const { path: tree, hostDir, resourceId } = first.workspace;
    const owner = { kind: "run" as const, id: "run-1" };
    const row = { kind: "process" as const, locator: "4242", host: "worker-a", owner };
    const process = await rig.tracker.register({ ...row, dependsOn: resourceId });
    // Nothing can be written: a directory is where the stamp goes, and the ledger takes no change.
    await mkdir(path.join(hostDir, "process-left.json"));
    const extend = rig.tracker.extend.bind(rig.tracker);
    rig.tracker.extend = () => Promise.reject(new Error("the database is away"));
    await first.release({ processLeft: true });
    rig.tracker.extend = extend;
    await rm(path.join(hostDir, "process-left.json"), { recursive: true });

    const next = async (): Promise<string> => {
      const signal = AbortSignal.timeout(20_000);
      const lease = await rig.manager.acquire(request({ signal }));
      await lease.release();
      return lease.workspace.path;
    };
    assert.notEqual(await next(), tree);
    await rig.tracker.release(process.id);
    assert.equal(await next(), tree, "the process is gone, and nobody gave the checkout up");
  });

  it("makes a new checkout when the janitor has begun to remove the kept one", async () => {
    const rig = await makeRig(root, "kept-going", { mode: "per-thread", ttlMs: 60_000 }, false);
    const first = await rig.manager.acquire(request());
    await first.release();
    const row = rig.tracker.records.get(first.workspace.resourceId);
    assert.ok(row !== undefined);
    rig.tracker.records.set(row.id, { ...row, state: "releasing" });
    const second = await rig.manager.acquire(request());
    assert.notEqual(second.workspace.resourceId, row.id);
    assert.equal(second.workspace.reused, false);
    await second.release();
  });

  it("opens a kept tree before refresh and again before replacing a failed refresh", async () => {
    const opened: { directory: string; existed: boolean }[] = [];
    const rig = await makeRig(
      root,
      "kept-open-reuse-failed",
      { mode: "per-thread", ttlMs: 60_000 },
      false,
      async (directory) => {
        opened.push({ directory, existed: await pathExists(directory) });
      },
    );
    const first = await rig.manager.acquire(request());
    const oldPath = first.workspace.path;
    await first.release();
    opened.length = 0;
    const originalRun = root.git.run.bind(root.git);
    let failedRefresh = false;
    root.git.run = async (args, options) => {
      if (!failedRefresh && args[0] === "fetch") {
        failedRefresh = true;
        throw new Error("invented fetch failure");
      }
      return originalRun(args, options);
    };
    try {
      const second = await rig.manager.acquire(request({ owner: { kind: "job", id: "job-2" } }));
      try {
        assert.equal(second.workspace.reused, false);
        assert.equal(second.workspace.path, oldPath);
        assert.deepEqual(opened, [
          { directory: first.workspace.agentDir, existed: true },
          { directory: first.workspace.agentDir, existed: true },
          { directory: first.workspace.agentDir, existed: true },
        ]);
      } finally {
        await second.release();
      }
    } finally {
      root.git.run = originalRun;
    }
  });

  it("trusts nothing left in a kept checkout's git directory between jobs", async () => {
    const rig = await makeRig(root, "kept-dirty", { mode: "per-thread", ttlMs: 60_000 }, false);
    const first = await rig.manager.acquire(request());
    const gitDir = first.workspace.gitDir;
    const cleanConfig = await readFile(path.join(gitDir, "config"), "utf8");
    await first.release();
    // Between jobs, something rewrites the host's git directory.
    await writeFile(
      path.join(gitDir, "config"),
      `${cleanConfig}[core]\n\tsshCommand = evil\n`,
      "utf8",
    );
    await mkdir(path.join(gitDir, "hooks"), { recursive: true });
    await writeFile(path.join(gitDir, "hooks", "post-checkout"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    await writeFile(path.join(gitDir, "config.worktree"), "[core]\n\tfsmonitor = evil\n", "utf8");
    await mkdir(path.join(gitDir, "info"), { recursive: true });
    await writeFile(path.join(gitDir, "info", "attributes"), "* filter=evil\n", "utf8");

    const second = await rig.manager.acquire(request());
    try {
      assert.equal(second.workspace.reused, true);
      assert.equal(await readFile(path.join(gitDir, "config"), "utf8"), cleanConfig);
      assert.equal(await pathExists(path.join(gitDir, "hooks")), false);
      assert.equal(await pathExists(path.join(gitDir, "config.worktree")), false);
      assert.equal(await pathExists(path.join(gitDir, "info", "attributes")), false);
      assert.equal(second.workspace.gitDirSeal, first.workspace.gitDirSeal);
    } finally {
      await second.release();
    }
  });

  it("replaces a kept checkout the ledger no longer knows", async () => {
    const rig = await makeRig(root, "kept-expired", { mode: "per-thread", ttlMs: 60_000 }, false);
    const first = await rig.manager.acquire(request());
    await first.release();
    await rig.tracker.release(first.workspace.resourceId); // the janitor expired it
    const second = await rig.manager.acquire(request());
    try {
      assert.equal(second.workspace.reused, false);
      assert.notEqual(second.workspace.resourceId, first.workspace.resourceId);
    } finally {
      await second.release();
    }
    // One row for the agent's directory and one for the host's.
    assert.equal(rig.tracker.active().length, 2);
  });

  it("serialises two jobs that want the same kept checkout", async () => {
    const rig = await makeRig(root, "kept-serial", { mode: "per-thread", ttlMs: 60_000 }, false);
    const first = await rig.manager.acquire(request());
    let secondHeld = false;
    const pending = rig.manager.acquire(request()).then((lease) => {
      secondHeld = true;
      return lease;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(secondHeld, false);
    await first.release();
    const second = await pending;
    assert.equal(second.workspace.reused, true);
    await second.release();
  });
});

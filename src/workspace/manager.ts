import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Clock, Logger, ResourceRecord, ResourceTracker } from "../core/types.js";
import { CHECKOUT_OF } from "../core/types.js";
import type { MirrorCache } from "./cache.js";
import { readStamp } from "./cache.js";
import { resetGitDirConfig, sealGitDir, writeAgentRepo } from "./agentRepo.js";
import { shareAgentTree, shareHostObjects } from "./agentTree.js";
import type { GitAuth, GitRunner } from "./git.js";
import type { KeyedLock, ReleaseLock } from "./lock.js";
import { initBare, objectFormatOf, readObjectFormat } from "./objectFormat.js";
import type { WorkRootLayout } from "./paths.js";
import { safeDirName } from "./paths.js";
import { assertFullSha, assertSafeBranchName, isSafeSourceRef } from "./refs.js";
import { clearStaleGitLocks, pathExists, removeTree } from "./remove.js";
import { HeadMovedError } from "./types.js";
import type {
  ReleaseOptions,
  Workspace,
  WorkspaceLease,
  WorkspaceManager,
  WorkspacePolicy,
  WorkspaceRequest,
} from "./types.js";
import { secureWorkFolders } from "./workFolders.js";

const STAMP = "resource.json";
const HOST_STAMP = "host-resource.json";
/** In the host's half of a kept checkout that a process may still write to. */
const LEFT_STAMP = "process-left.json";

/** The two directories of one workspace: one under the work root, one under the host root. */
interface Dirs {
  readonly agentDir: string;
  readonly hostDir: string;
}
/** Where the fetched head is kept. A private ref, so a branch name can never collide with it. */
const HEAD_REF = "refs/hail/head";

/** What the manager needs from its host. */
export interface GitWorkspaceManagerOptions {
  readonly git: GitRunner;
  readonly layout: WorkRootLayout;
  readonly lock: KeyedLock;
  readonly cache: MirrorCache;
  readonly tracker: ResourceTracker;
  readonly clock: Clock;
  readonly log: Logger;
  /** This host's name in the ledger. */
  readonly host: string;
  readonly policy: WorkspacePolicy;
  /**
   * The checkout is also used by `workspace.run_as`. Directories stay owned
   * by this user; the group (from a setgid parent) may write. The host's git
   * objects are made readable and the rest of that git dir is not.
   */
  readonly shareWithAgent?: boolean;
  /** Repairs group access after agent processes end and before host cleanup. */
  readonly openAgentTree?: (directory: string) => Promise<void>;
}

/**
 * Creates and removes checkouts: working trees under the work root, the
 * host's git directories under the host root.
 *
 * Default policy: one workspace per job, registered in the ledger before its
 * directory is made and removed when the lease is released. With the
 * per-thread policy one checkout per pull request is kept between jobs,
 * locked while in use, and given a time-to-live that each use extends.
 *
 * A checkout given back with a process still in it is never removed here and
 * never used again. The row of every process in it depends on the row of
 * the agent's half, and that one on the row of the host's half, so the janitor
 * waits until the last process is gone. Until then the thread's jobs get checkouts
 * of their own: the ledger says so without anything written on release, which
 * also holds for a checkout whose worker was killed. The time of every
 * checkout that stays is up at once, so `countLeftCheckouts` finds it.
 */
export class GitWorkspaceManager implements WorkspaceManager {
  private readonly options: GitWorkspaceManagerOptions;

  constructor(options: GitWorkspaceManagerOptions) {
    this.options = options;
  }

  async withWorkspace<T>(
    request: WorkspaceRequest,
    fn: (workspace: Workspace, leave: () => void) => Promise<T>,
  ): Promise<T> {
    const lease = await this.acquire(request);
    let processLeft = false;
    try {
      return await fn(lease.workspace, () => {
        processLeft = true;
      });
    } finally {
      await lease.release({ processLeft });
    }
  }

  async acquire(request: WorkspaceRequest): Promise<WorkspaceLease> {
    // Validate before anything is registered or created: these values are untrusted.
    assertSafeBranchName(request.branch, "the head branch");
    assertFullSha(request.headSha, "the head commit");
    if (request.remoteUrl.startsWith("-")) throw new TypeError("invalid remote URL");
    const headRef = request.headRef ?? null;
    if (headRef !== null && !isSafeSourceRef(headRef)) {
      throw new TypeError("the head ref is not a plain ref");
    }
    if (this.options.shareWithAgent === true) await secureWorkFolders(this.options.layout);
    return this.options.policy.mode === "ephemeral"
      ? this.acquireEphemeral(request)
      : this.acquirePerThread(request, this.options.policy.ttlMs);
  }

  private async acquireEphemeral(request: WorkspaceRequest): Promise<WorkspaceLease> {
    const { layout, tracker, host, log } = this.options;
    const name = `${safeDirName("j", `${request.threadKey}:${request.owner.id}`)}-${randomBytes(4).toString("hex")}`;
    const dirs: Dirs = {
      agentDir: path.join(layout.jobs, name),
      hostDir: path.join(layout.hostJobs, name),
    };
    const expiry = request.expiresAt === undefined ? {} : { expiresAt: request.expiresAt };
    // Register before create: from here on a crash leaves rows the janitor can act on.
    const common = { kind: "workspace" as const, host, owner: request.owner, ...expiry };
    const hostRecord = await tracker.register({ ...common, locator: dirs.hostDir });
    let record: ResourceRecord;
    try {
      const needs = { dependsOn: hostRecord.id, meta: { [CHECKOUT_OF]: request.threadKey } };
      record = await tracker.register({ ...common, locator: dirs.agentDir, ...needs });
    } catch (error) {
      await tracker.release(hostRecord.id);
      throw error;
    }
    let released = false;
    const release = async ({ processLeft = false }: ReleaseOptions = {}): Promise<void> => {
      if (released) return;
      released = true;
      if (processLeft) {
        log.event("workspace.left", { thread: request.threadKey, mode: "ephemeral" });
        await this.expire([record.id, hostRecord.id]);
        return;
      }
      try {
        await this.options.openAgentTree?.(dirs.agentDir);
        await removeTree(layout.root, dirs.agentDir);
        await tracker.release(record.id);
        await removeTree(layout.hostRoot, dirs.hostDir);
        await tracker.release(hostRecord.id);
        log.event("workspace.released", { thread: request.threadKey, mode: "ephemeral" });
      } catch (error) {
        // The ledger row stays, so the janitor retries the removal.
        await this.expire([record.id, hostRecord.id]);
        log.event("workspace.release-failed", {
          thread: request.threadKey,
          error: error instanceof Error ? error.message : "unknown",
        });
      }
    };
    try {
      await makeScratch(dirs, this.options.shareWithAgent === true);
      const fromCache = await this.populate(request, dirs);
      return {
        workspace: await this.describe(request, dirs, record.id, false, fromCache),
        release,
      };
    } catch (error) {
      await release();
      throw error;
    }
  }

  private async acquirePerThread(
    request: WorkspaceRequest,
    ttlMs: number,
  ): Promise<WorkspaceLease> {
    const { layout, tracker, host, lock, clock, log } = this.options;
    const name = safeDirName("t", request.threadKey);
    const dirs: Dirs = {
      agentDir: path.join(layout.threads, name),
      hostDir: path.join(layout.hostThreads, name),
    };
    // Held for the whole lease: two jobs never share one checkout.
    const unlock: ReleaseLock = await lock.acquire(dirs.agentDir, request.signal);
    let released = false;
    const ids: string[] = [];
    const release = async ({ processLeft = false }: ReleaseOptions = {}): Promise<void> => {
      if (released) return;
      released = true;
      if (processLeft) {
        log.event("workspace.left", { thread: request.threadKey, mode: "per-thread" });
        // Without the stamp the row of the process still keeps the next job out.
        await writeFile(path.join(dirs.hostDir, LEFT_STAMP), "", "utf8").catch(() => undefined);
        await this.expire(ids);
      }
      await unlock().catch(() => undefined);
      log.event("workspace.released", { thread: request.threadKey, mode: "per-thread" });
    };
    try {
      if (await this.isLeftBehind(dirs)) {
        await release();
        return await this.acquireEphemeral(request);
      }
      const expiresAt = new Date(clock.now().getTime() + ttlMs);
      // The stamps live in the host's half: an agent cannot point the ledger elsewhere.
      const stamp = path.join(dirs.hostDir, STAMP);
      const hostStamp = path.join(dirs.hostDir, HOST_STAMP);
      const repoDir = path.join(dirs.agentDir, "repo");
      const gitDir = path.join(dirs.hostDir, "git");
      let resourceId = await readStamp(stamp);
      let hostResourceId = await readStamp(hostStamp);
      let reused = false;
      if (
        resourceId !== null &&
        hostResourceId !== null &&
        (await pathExists(path.join(gitDir, "HEAD")))
      ) {
        try {
          for (const id of [resourceId, hostResourceId]) {
            // The janitor has begun to remove it.
            if (!(await tracker.extend(id, expiresAt))) throw new Error("no longer in the ledger");
          }
          // Nothing written there since the last job is trusted: start from the host's own configuration.
          const format = objectFormatOf(request.headSha);
          if ((await readObjectFormat(gitDir)) !== format) {
            throw new Error("the kept checkout has another object format than the head");
          }
          await resetGitDirConfig(gitDir, format);
          // The checkout's lock is held: old lock files and worktree records
          // left by a killed process are dropped.
          await clearStaleGitLocks(gitDir, clock.now());
          await this.options.git.run(["worktree", "prune"], { cwd: dirs.hostDir, gitDir });
          await mkdir(repoDir, { recursive: true });
          await this.refresh(request, dirs);
          reused = true;
        } catch (error) {
          if (error instanceof HeadMovedError || request.signal?.aborted === true) throw error;
          // A checkout that cannot be refreshed is replaced, never repaired in place.
          log.event("workspace.reuse-failed", {
            thread: request.threadKey,
            error: error instanceof Error ? error.message : "unknown",
          });
        }
      }
      let fromCache = false;
      if (!reused) {
        await this.options.openAgentTree?.(dirs.agentDir);
        await removeTree(layout.root, dirs.agentDir);
        await removeTree(layout.hostRoot, dirs.hostDir);
        if (resourceId !== null) await tracker.release(resourceId);
        if (hostResourceId !== null) await tracker.release(hostResourceId);
        const owner = { kind: "thread" as const, id: request.threadKey };
        const common = { kind: "workspace" as const, host, owner, expiresAt };
        const hostRecord = await tracker.register({ ...common, locator: dirs.hostDir });
        const needs = { dependsOn: hostRecord.id, meta: { [CHECKOUT_OF]: request.threadKey } };
        const record = await tracker.register({ ...common, locator: dirs.agentDir, ...needs });
        resourceId = record.id;
        hostResourceId = hostRecord.id;
        await makeScratch(dirs, this.options.shareWithAgent === true);
        await writeFile(stamp, JSON.stringify({ resourceId }), "utf8");
        await writeFile(hostStamp, JSON.stringify({ resourceId: hostRecord.id }), "utf8");
        fromCache = await this.populate(request, dirs);
      }
      ids.push(...[resourceId, hostResourceId].filter((id) => id !== null));
      return {
        workspace: await this.describe(request, dirs, resourceId ?? "", reused, fromCache),
        release,
      };
    } catch (error) {
      await release();
      throw error;
    }
  }

  /** Nobody uses these again, so their time is up; the janitor still waits for their processes. */
  private async expire(ids: readonly string[]): Promise<void> {
    const { tracker, clock } = this.options;
    for (const id of ids) await tracker.extend(id, clock.now()).catch(() => false);
  }

  /**
   * Whether a kept checkout belongs to the janitor: a process may still write
   * to it, or it is half removed. Both halves come and go one after the other,
   * so a half without the host's stamps counts as well.
   */
  private async isLeftBehind({ agentDir, hostDir }: Dirs): Promise<boolean> {
    if (await pathExists(path.join(hostDir, LEFT_STAMP))) return true;
    const stamp = path.join(hostDir, STAMP);
    if (!(await pathExists(stamp))) {
      return (await pathExists(agentDir)) || (await pathExists(hostDir));
    }
    const id = await readStamp(stamp);
    return id !== null && (await this.options.tracker.isNeeded(id));
  }

  /**
   * Makes `<hostDir>/git` the host's git directory and `<agentDir>/repo`
   * a working tree of the requested head. Returns whether the cache
   * supplied the objects.
   */
  private async populate(request: WorkspaceRequest, dirs: Dirs): Promise<boolean> {
    const { git, cache } = this.options;
    const { hostDir } = dirs;
    const gitDir = path.join(hostDir, "git");
    const signal = request.signal === undefined ? {} : { signal: request.signal };
    // The commit that was asked for says which format the remote has.
    const format = objectFormatOf(request.headSha);
    const { repo } = request;
    const fromCache = await cache.cloneInto(repo, authOf(request), gitDir, format, request.signal);
    if (!fromCache) await initBare(git, gitDir, format, { cwd: hostDir, ...signal });
    // The host writes the whole configuration itself; nothing is inherited from a clone.
    await resetGitDirConfig(gitDir, format);
    await mkdir(path.join(dirs.agentDir, "repo"), { recursive: true });
    await this.refresh(request, dirs);
    return fromCache;
  }

  /**
   * Fetches the head, proves it is the requested commit, and checks it out
   * on the head branch with a clean tree. Throws {@link HeadMovedError} when
   * the remote has a different commit, or with `orAncestor` when the commit is
   * not in the ref's history any more. Every call names the host's git
   * directory, so nothing in the working tree is ever opened as a repository.
   */
  private async refresh(request: WorkspaceRequest, dirs: Dirs): Promise<void> {
    const { git, layout } = this.options;
    await this.options.openAgentTree?.(dirs.agentDir);
    const repoDir = path.join(dirs.agentDir, "repo");
    const { hostDir } = dirs;
    const signal = request.signal === undefined ? {} : { signal: request.signal };
    const local = {
      cwd: hostDir,
      gitDir: path.join(hostDir, "git"),
      ...signal,
    };
    const inTree = { ...local, workTree: repoDir };
    const source = request.headRef ?? `refs/heads/${request.branch}`;
    const remote = { ...local, auth: authOf(request), transfer: true };
    try {
      await git.run(
        ["fetch", "--no-tags", "--force", "--", request.remoteUrl, `+${source}:${HEAD_REF}`],
        remote,
      );
    } catch (error) {
      // Only a remote that answers "no such ref" proves the head is gone.
      // Any other failure stays a failure, so an outage never ends a job quietly.
      const listed = await git
        .run(["ls-remote", "--exit-code", "--", request.remoteUrl, source], {
          ...remote,
          okExitCodes: [0, 2],
        })
        .catch(() => null);
      if (listed?.exitCode === 2) throw new HeadMovedError(request.headSha, null);
      throw error;
    }
    const tip = await git.text(["rev-parse", "--verify", `${HEAD_REF}^{commit}`], local);
    if (tip !== request.headSha) {
      const { headSha } = request;
      // A rewritten branch may not even have brought the commit along.
      const inHistory =
        request.orAncestor === true &&
        (await git.test(["rev-parse", "--verify", "--quiet", `${headSha}^{commit}`], local)) &&
        (await git.test(["merge-base", "--is-ancestor", headSha, tip], local));
      if (!inHistory) throw new HeadMovedError(headSha, tip);
    }

    // The repository an earlier agent used is thrown away, never reused or read.
    await removeTree(layout.root, path.join(repoDir, ".git"));
    // Whatever an earlier job left (a half merge, stray files) is thrown away too.
    if (await git.test(["rev-parse", "--verify", "--quiet", "HEAD"], local)) {
      await git.run(["reset", "--hard", "--quiet"], inTree);
    }
    await git.run(
      ["checkout", "--quiet", "--force", "-B", request.branch, request.headSha],
      inTree,
    );
    await git.run(["clean", "-ffdx", "--quiet"], inTree);

    const head = await git.text(["rev-parse", "HEAD"], local);
    const branch = await git.text(["symbolic-ref", "--short", "HEAD"], local);
    if (head !== request.headSha || branch !== request.branch) {
      throw new Error("the workspace is not at the requested head after checkout");
    }
    await writeAgentRepo(repoDir, path.join(hostDir, "git"), request.branch, request.headSha);
    if (this.options.shareWithAgent === true) {
      await shareAgentTree(repoDir);
      await shareHostObjects(layout.hostRoot, path.join(hostDir, "git"));
      // A checkout from an earlier version may still have a folder the agent can write.
      await chmod(dirs.agentDir, 0o2750);
      for (const dir of [path.join(dirs.agentDir, "home"), path.join(dirs.agentDir, "tmp")]) {
        await ensureAgentDirectory(dir, dirs.agentDir);
      }
    }
  }

  private async describe(
    request: WorkspaceRequest,
    dirs: Dirs,
    resourceId: string,
    reused: boolean,
    fromCache: boolean,
  ): Promise<Workspace> {
    this.options.log.event("workspace.acquired", {
      thread: request.threadKey,
      mode: this.options.policy.mode,
      reused,
      fromCache,
    });
    return {
      path: path.join(dirs.agentDir, "repo"),
      agentDir: dirs.agentDir,
      hostDir: dirs.hostDir,
      gitDir: path.join(dirs.hostDir, "git"),
      gitDirSeal: await sealGitDir(path.join(dirs.hostDir, "git")),
      homeDir: path.join(dirs.agentDir, "home"),
      tempDir: path.join(dirs.agentDir, "tmp"),
      repo: request.repo,
      threadKey: request.threadKey,
      branch: request.branch,
      headSha: request.headSha,
      remoteUrl: request.remoteUrl,
      resourceId,
      reused,
      fromCache,
    };
  }
}

/**
 * Creates the two directories of a workspace: the agent's (working tree,
 * home and temporary directory, everything an agent may write) under the
 * work root, and the host's (git directory and scratch space) under the
 * host root.
 */
async function makeScratch(dirs: Dirs, share: boolean): Promise<void> {
  const home = path.join(dirs.agentDir, "home");
  const tmp = path.join(dirs.agentDir, "tmp");
  await mkdir(home, { recursive: true });
  await mkdir(tmp, { recursive: true });
  await mkdir(path.join(dirs.hostDir, "tmp"), { recursive: true, mode: 0o700 });
  if (!share) return;
  // The agent passes through its folder but cannot replace what the host made in it.
  await chmod(dirs.agentDir, 0o2750);
  // The kernel copies setgid from the parent but not the group-write bit.
  for (const dir of [home, tmp]) await ensureAgentDirectory(dir, dirs.agentDir);
}

/** An agent can rename entries in its shared parent; validate before host-side chmod. */
export async function ensureAgentDirectory(target: string, parent: string): Promise<void> {
  const info = await lstat(target).catch(() => null);
  if (info === null || !info.isDirectory() || info.uid !== process.getuid?.()) {
    if (info !== null) await removeTree(parent, target);
    await mkdir(target, { mode: 0o700 });
  }
  const handle = await open(
    target,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const current = await handle.stat();
    if (!current.isDirectory() || current.uid !== process.getuid?.())
      throw new Error(`workspace directory is not owned by the worker: ${target}`);
    await handle.chmod(0o2770);
  } finally {
    await handle.close();
  }
}

/** The remote and its credentials as one value; anonymous when the request has none. */
function authOf(request: WorkspaceRequest): GitAuth {
  return request.credentials === undefined
    ? { url: request.remoteUrl }
    : { url: request.remoteUrl, credentials: request.credentials };
}

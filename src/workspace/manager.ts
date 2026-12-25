import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Clock, Logger, ResourceTracker } from "../core/types.js";
import type { MirrorCache } from "./cache.js";
import { readStamp } from "./cache.js";
import { resetGitDirConfig, sealGitDir, writeAgentRepo } from "./agentRepo.js";
import type { GitAuth, GitRunner } from "./git.js";
import type { KeyedLock, ReleaseLock } from "./lock.js";
import type { WorkRootLayout } from "./paths.js";
import { safeDirName } from "./paths.js";
import { assertFullSha, assertSafeBranchName, isSafeSourceRef } from "./refs.js";
import { clearStaleGitLocks, pathExists, removeTree } from "./remove.js";
import { HeadMovedError } from "./types.js";
import type {
  Workspace,
  WorkspaceLease,
  WorkspaceManager,
  WorkspacePolicy,
  WorkspaceRequest,
} from "./types.js";

const STAMP = "resource.json";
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
}

/**
 * Creates and removes checkouts under the work root.
 *
 * Default policy: one workspace per job, registered in the ledger before its
 * directory is made and removed when the lease is released. With the
 * per-thread policy one checkout per pull request is kept between jobs,
 * locked while in use, and given a time-to-live that each use extends.
 */
export class GitWorkspaceManager implements WorkspaceManager {
  private readonly options: GitWorkspaceManagerOptions;

  constructor(options: GitWorkspaceManagerOptions) {
    this.options = options;
  }

  async withWorkspace<T>(
    request: WorkspaceRequest,
    fn: (workspace: Workspace) => Promise<T>,
  ): Promise<T> {
    const lease = await this.acquire(request);
    try {
      return await fn(lease.workspace);
    } finally {
      await lease.release();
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
    return this.options.policy.mode === "ephemeral"
      ? this.acquireEphemeral(request)
      : this.acquirePerThread(request, this.options.policy.ttlMs);
  }

  private async acquireEphemeral(request: WorkspaceRequest): Promise<WorkspaceLease> {
    const { layout, tracker, host, log } = this.options;
    const name = `${safeDirName("j", `${request.threadKey}:${request.owner.id}`)}-${randomBytes(4).toString("hex")}`;
    const container = path.join(layout.jobs, name);
    // Register before create: from here on a crash leaves a row the janitor can act on.
    const record = await tracker.register({
      kind: "workspace",
      locator: container,
      host,
      owner: request.owner,
    });
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      try {
        await removeTree(layout.root, container);
        await tracker.release(record.id);
        log.event("workspace.released", { thread: request.threadKey, mode: "ephemeral" });
      } catch (error) {
        // The ledger row stays, so the janitor retries the removal.
        log.event("workspace.release-failed", {
          thread: request.threadKey,
          error: error instanceof Error ? error.message : "unknown",
        });
      }
    };
    try {
      await makeScratch(container);
      const fromCache = await this.populate(request, container);
      return {
        workspace: await this.describe(request, container, record.id, false, fromCache),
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
    const container = path.join(layout.threads, safeDirName("t", request.threadKey));
    // Held for the whole lease: two jobs never share one checkout.
    const unlock: ReleaseLock = await lock.acquire(container, request.signal);
    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      await unlock().catch(() => undefined);
      log.event("workspace.released", { thread: request.threadKey, mode: "per-thread" });
    };
    try {
      const expiresAt = new Date(clock.now().getTime() + ttlMs);
      const stamp = path.join(container, "host", STAMP);
      const repoDir = path.join(container, "agent", "repo");
      let resourceId = await readStamp(stamp);
      let reused = false;
      const hostDir = path.join(container, "host");
      const gitDir = path.join(hostDir, "git");
      if (resourceId !== null && (await pathExists(path.join(gitDir, "HEAD")))) {
        try {
          await tracker.extend(resourceId, expiresAt);
          // The checkout's lock is held: old lock files and worktree records
          // left by a killed process are dropped.
          // Nothing written there since the last job is trusted: start from the host's own configuration.
          await resetGitDirConfig(gitDir);
          await clearStaleGitLocks(gitDir, clock.now());
          await this.options.git.run(["worktree", "prune"], { cwd: hostDir, gitDir });
          await mkdir(repoDir, { recursive: true });
          await this.refresh(request, container);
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
        await removeTree(layout.root, container);
        if (resourceId !== null) await tracker.release(resourceId);
        const record = await tracker.register({
          kind: "workspace",
          locator: container,
          host,
          owner: { kind: "thread", id: request.threadKey },
          expiresAt,
        });
        resourceId = record.id;
        await makeScratch(container);
        await writeFile(stamp, JSON.stringify({ resourceId }), "utf8");
        fromCache = await this.populate(request, container);
      }
      return {
        workspace: await this.describe(request, container, resourceId ?? "", reused, fromCache),
        release,
      };
    } catch (error) {
      await release();
      throw error;
    }
  }

  /**
   * Makes `<container>/host/git` the host's git directory and `<container>/agent/repo`
   * a working tree of the requested head. Returns whether the cache
   * supplied the objects.
   */
  private async populate(request: WorkspaceRequest, container: string): Promise<boolean> {
    const { git, cache } = this.options;
    const hostDir = path.join(container, "host");
    const gitDir = path.join(hostDir, "git");
    const signal = request.signal === undefined ? {} : { signal: request.signal };
    const fromCache = await cache.cloneInto(request.repo, authOf(request), gitDir, request.signal);
    if (!fromCache) {
      await git.run(["init", "--bare", "--quiet", "--", gitDir], { cwd: hostDir, ...signal });
    }
    // The host writes the whole configuration itself; nothing is inherited from a clone.
    await resetGitDirConfig(gitDir);
    await mkdir(path.join(container, "agent", "repo"), { recursive: true });
    await this.refresh(request, container);
    return fromCache;
  }

  /**
   * Fetches the head, proves it is the requested commit, and checks it out
   * on the head branch with a clean tree. Throws {@link HeadMovedError} when
   * the remote has a different commit. Every call names the host's git
   * directory, so nothing in the working tree is ever opened as a repository.
   */
  private async refresh(request: WorkspaceRequest, container: string): Promise<void> {
    const { git, layout } = this.options;
    const repoDir = path.join(container, "agent", "repo");
    const hostDir = path.join(container, "host");
    const signal = request.signal === undefined ? {} : { signal: request.signal };
    const local = {
      cwd: hostDir,
      gitDir: path.join(hostDir, "git"),
      workTree: repoDir,
      ...signal,
    };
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
    if (tip !== request.headSha) throw new HeadMovedError(request.headSha, tip);

    // The repository an earlier agent used is thrown away, never reused or read.
    await removeTree(layout.root, path.join(repoDir, ".git"));
    // Whatever an earlier job left (a half merge, stray files) is thrown away too.
    if (await git.test(["rev-parse", "--verify", "--quiet", "HEAD"], local)) {
      await git.run(["reset", "--hard", "--quiet"], local);
    }
    await git.run(["checkout", "--quiet", "--force", "-B", request.branch, request.headSha], local);
    await git.run(["clean", "-ffdx", "--quiet"], local);

    const head = await git.text(["rev-parse", "HEAD"], local);
    const branch = await git.text(["symbolic-ref", "--short", "HEAD"], local);
    if (head !== request.headSha || branch !== request.branch) {
      throw new Error("the workspace is not at the requested head after checkout");
    }
    await writeAgentRepo(repoDir, path.join(hostDir, "git"), request.branch, request.headSha);
  }

  private async describe(
    request: WorkspaceRequest,
    container: string,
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
      path: path.join(container, "agent", "repo"),
      container,
      agentDir: path.join(container, "agent"),
      hostDir: path.join(container, "host"),
      gitDir: path.join(container, "host", "git"),
      gitDirSeal: await sealGitDir(path.join(container, "host", "git")),
      homeDir: path.join(container, "agent", "home"),
      tempDir: path.join(container, "agent", "tmp"),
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
 * Creates the container's two halves: `agent/` (working tree, home and
 * temporary directory, everything an agent may write) and `host/` (the
 * host's git directory and scratch space, which no agent is given).
 */
async function makeScratch(container: string): Promise<void> {
  await mkdir(path.join(container, "agent", "home"), { recursive: true });
  await mkdir(path.join(container, "agent", "tmp"), { recursive: true });
  await mkdir(path.join(container, "host", "tmp"), { recursive: true });
}

/** The remote and its credentials as one value; anonymous when the request has none. */
function authOf(request: WorkspaceRequest): GitAuth {
  return request.credentials === undefined
    ? { url: request.remoteUrl }
    : { url: request.remoteUrl, credentials: request.credentials };
}

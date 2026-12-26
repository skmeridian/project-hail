/** The git side of the live check: a checkout, one commit and one push, made as a worker makes them. */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import type { Clock, Logger } from "../../src/core/types.js";
import type { CodeHost, RepoRef, Sha } from "../../src/forge/types.js";
import { MirrorCache } from "../../src/workspace/cache.js";
import type { CommitIdentity, GitRunner } from "../../src/workspace/git.js";
import { GitHost } from "../../src/workspace/hostGit.js";
import { KeyedLock } from "../../src/workspace/lock.js";
import { GitWorkspaceManager } from "../../src/workspace/manager.js";
import { resolveWorkRoot } from "../../src/workspace/paths.js";
import type { PushPolicy } from "../../src/workspace/policy.js";
import type { PushOutcome } from "../../src/workspace/types.js";
import { MemoryResourceTracker } from "../../test/fakes/resourceTracker.js";

/** One push: a new file on top of `head`, sent to `branch`. */
export interface PushTry {
  readonly branch: string;
  readonly head: Sha;
  /** Path of the new file, with `/` between its parts. */
  readonly file: string;
  readonly text: string;
}

export interface GitSide {
  push(wanted: PushTry): Promise<PushOutcome>;
}

export interface GitSideOptions {
  /** Runs every process through the git gate. */
  readonly git: GitRunner;
  /** The run's own folder. It must exist; whoever made it removes it. */
  readonly folder: string;
  /** Behind the write guard: it issues the credential of every push. */
  readonly host: CodeHost;
  readonly repo: RepoRef;
  readonly identity: CommitIdentity;
  readonly clock: Clock;
}

const SILENT: Logger = { event: () => undefined, child: () => SILENT };

/** No path is protected: the workflow file must reach the code host, whose refusal is what is looked for. */
const POLICY: PushPolicy = {
  ...{ protectedPaths: [], testPaths: [], harnessPaths: [], lockfiles: [] },
  ...{ maxFiles: 1, maxFileBytes: 1000, maxChangedLines: 20 },
};

/**
 * The address a code host knows an App's commits by. Without it nobody could
 * tell later that the last commit of a branch is the tool's own.
 */
export const appIdentity = (selfId: number, login: string): CommitIdentity => ({
  name: "live check",
  email: `${String(selfId)}+${login}@users.noreply.github.com`,
});

/** Builds the worker's own workspace module, without a cache, below the run's folder. */
export async function createGitSide(options: GitSideOptions): Promise<GitSide> {
  const { git, folder, host, repo, identity, clock } = options;
  const [workRoot, hostRoot] = [path.join(folder, "work"), path.join(folder, "host")];
  await mkdir(workRoot);
  await mkdir(hostRoot);
  const parts = {
    ...{ git, clock, log: SILENT, host: "live-check" },
    layout: await resolveWorkRoot(workRoot, hostRoot),
    // One process and one checkout at a time: there is nobody else to keep out.
    lock: new KeyedLock(() => Promise.resolve(() => Promise.resolve())),
    tracker: new MemoryResourceTracker(),
  };
  const cache = new MirrorCache({ ...parts, policy: { enabled: false, maxAgeMs: 0, ttlMs: 0 } });
  const workspaces = new GitWorkspaceManager({ ...parts, cache, policy: { mode: "ephemeral" } });
  const hostGit = new GitHost({ git, log: SILENT, identity, lockfiles: [], pushPolicy: POLICY });
  const url = `https://github.com/${repo.slug}.git`;
  let pushes = 0;
  return {
    push: async ({ branch, head, file, text }) => {
      const id = `push-${String((pushes += 1))}`;
      const credentials = await host.identity.gitCredentials(repo);
      const request = {
        ...{ repo, threadKey: `${repo.slug}#live-check`, owner: { kind: "job" as const, id } },
        ...{ remoteUrl: url, branch, headSha: head },
        ...(credentials === null ? {} : { credentials }),
      };
      return workspaces.withWorkspace(request, async (workspace) => {
        const target = path.join(workspace.path, ...file.split("/"));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, text, "utf8");
        await hostGit.commitLeftovers(workspace, "test: an invented change");
        const auth = { url, credentials: await host.identity.pushCredentials(repo) };
        return hostGit.push(workspace, { host, auth });
      });
    },
  };
}

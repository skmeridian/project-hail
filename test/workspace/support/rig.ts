import { mkdir } from "node:fs/promises";
import path from "node:path";

import { MirrorCache } from "../../../src/workspace/cache.js";
import type { GitRunner } from "../../../src/workspace/git.js";
import { GitHost } from "../../../src/workspace/hostGit.js";
import { KeyedLock } from "../../../src/workspace/lock.js";
import { GitWorkspaceManager } from "../../../src/workspace/manager.js";
import { resolveWorkRoot } from "../../../src/workspace/paths.js";
import type {
  ArtifactWriter,
  LockfileRegeneration,
  PreservedWork,
  PushPolicy,
  RegenerateLockfile,
  WorkspaceLease,
  WorkspacePolicy,
} from "../../../src/workspace/types.js";
import { MemoryLogger } from "../../fakes/logger.js";
import type { Origin, TempRoot } from "./harness.js";
import { memoryAdvisory, MemoryTracker, systemClock, TEST_IDENTITY } from "./harness.js";

/** A permissive policy with the path rules a typical repository would configure. */
export const TEST_POLICY: PushPolicy = {
  protectedPaths: [".github/**", "hail.config.yaml"],
  testPaths: ["test/**"],
  harnessPaths: ["vitest.config.ts"],
  lockfiles: [{ lockfile: "deps.lock", manifests: ["deps.json"] }],
  maxFiles: 50,
  maxFileBytes: 100_000,
  maxChangedLines: 5_000,
};

/** The lockfile the test repositories use, rebuilt by an invented command. */
export const TEST_LOCKFILES: readonly LockfileRegeneration[] = [
  { lockfile: "deps.lock", command: ["widget-pm", "lock"] },
];

/**
 * Rebuilds a lockfile the way a command would: `write` gets what the merge
 * starts from, and gives the new text, or null when the command failed.
 */
export function rebuildWith(
  git: GitRunner,
  write: (before: string, job: Parameters<RegenerateLockfile>[0]) => string | null,
): RegenerateLockfile {
  return async (job) => {
    const at = { cwd: job.workspace.hostDir, gitDir: job.workspace.gitDir };
    const before = await git.run(["cat-file", "blob", `${job.tree}:${job.lockfile}`], at);
    const after = write(before.stdout, job);
    if (after === null) return null;
    return git.text(["hash-object", "-w", "--stdin"], { ...at, stdin: after });
  };
}

/** Keeps preserved work in memory. */
export class MemoryArtifacts implements ArtifactWriter {
  readonly saved: PreservedWork[] = [];
  savePreservedWork(work: PreservedWork): Promise<{ id: string }> {
    this.saved.push(work);
    return Promise.resolve({ id: `artifact-${String(this.saved.length)}` });
  }
}

/** A manager, host git and fakes over one work root. */
export interface HostRig {
  readonly host: GitHost;
  readonly manager: GitWorkspaceManager;
  readonly tracker: MemoryTracker;
  readonly log: MemoryLogger;
  readonly workRoot: string;
  /** Acquires an ephemeral workspace of `branch` at `headSha`. */
  checkout(branch: string, headSha: string): Promise<WorkspaceLease>;
}

/** Builds a rig under `<root>/<name>`, by default with ephemeral workspaces and no cache. */
export async function makeHostRig(
  root: TempRoot,
  origin: Origin,
  name: string,
  options: { readonly cache?: boolean; readonly policy?: WorkspacePolicy } = {},
): Promise<HostRig> {
  const workRoot = path.join(root.dir, name);
  const hostRoot = path.join(root.dir, `${name}-host`);
  await mkdir(workRoot);
  await mkdir(hostRoot);
  const layout = await resolveWorkRoot(workRoot, hostRoot);
  const tracker = new MemoryTracker();
  const log = new MemoryLogger();
  const shared = {
    git: root.git,
    layout,
    lock: new KeyedLock(memoryAdvisory()),
    tracker,
    clock: systemClock,
    log,
    host: "host-a",
  };
  const cache = new MirrorCache({
    ...shared,
    policy: { enabled: options.cache === true, maxAgeMs: 0, ttlMs: 60_000 },
  });
  const manager = new GitWorkspaceManager({
    ...shared,
    cache,
    policy: options.policy ?? { mode: "ephemeral" },
  });
  const host = new GitHost({
    git: root.git,
    log,
    identity: TEST_IDENTITY,
    lockfiles: TEST_LOCKFILES,
    pushPolicy: TEST_POLICY,
  });
  let job = 0;
  return {
    host,
    manager,
    tracker,
    log,
    workRoot,
    checkout: (branch, headSha) =>
      manager.acquire({
        repo: { forgeId: "main", slug: "octo-org/widgets" },
        threadKey: "octo-org/widgets#7",
        owner: { kind: "job", id: `job-${String((job += 1))}` },
        remoteUrl: origin.url,
        branch,
        headSha,
      }),
  };
}

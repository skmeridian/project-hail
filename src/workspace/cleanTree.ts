import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import type { ResourceTracker } from "../core/types.js";
import { assertSealed } from "./agentRepo.js";
import type { GitRunner } from "./git.js";
import type { WorkRootLayout } from "./paths.js";
import { safeDirName } from "./paths.js";
import { removeTree } from "./remove.js";
import type { Workspace } from "./types.js";

/** What {@link withCleanTree} needs. */
export interface CleanTreeDeps {
  readonly git: GitRunner;
  readonly layout: Pick<WorkRootLayout, "root" | "jobs">;
  readonly tracker: ResourceTracker;
  readonly hostname: string;
}

/** The files of one commit, in a directory no agent has seen. */
export interface CleanTree {
  readonly repoDir: string;
  /** For home, temporary and cache directories. Beside `repoDir`, not inside it. */
  readonly scratchDir: string;
  /** A directory only the host uses; removed with the workspace. */
  readonly hostDir: string;
}

/**
 * Writes the files of a commit into a new directory, hands it to `use`, and
 * removes it.
 *
 * Invariants:
 * - The files come from the host's sealed git directory, never from the
 *   agent's working tree, so nothing uncommitted or ignored is in them.
 * - The directory is not inside anything an agent could write: tools that
 *   look for configuration in parent directories find none of the agent's.
 * - It is in the ledger before it exists and is released after it is gone,
 *   whatever `use` does. A failed removal leaves the row for the janitor.
 *
 * @param commit a full or abbreviated commit id the caller has verified
 */
export async function withCleanTree<T>(
  deps: CleanTreeDeps,
  request: {
    readonly workspace: Workspace;
    readonly commit: string;
    readonly jobId: string;
    readonly signal: AbortSignal;
  },
  use: (tree: CleanTree) => Promise<T>,
): Promise<T> {
  const { git, layout, tracker } = deps;
  const { workspace, commit, signal } = request;
  if (!/^[0-9a-f]{7,64}$/u.test(commit)) throw new TypeError("not a commit id");
  const name = safeDirName("c", randomUUID());
  const root = path.join(layout.jobs, name);
  const tree: CleanTree = {
    repoDir: path.join(root, "repo"),
    scratchDir: path.join(root, "scratch"),
    hostDir: path.join(workspace.hostDir, name),
  };
  const record = await tracker.register({
    kind: "workspace",
    locator: root,
    host: deps.hostname,
    owner: { kind: "job", id: request.jobId },
  });
  try {
    for (const dir of Object.values(tree) as string[]) await mkdir(dir, { recursive: true });
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const at = {
      cwd: tree.hostDir,
      gitDir: workspace.gitDir,
      workTree: tree.repoDir,
      // Its own index: the workspace's index keeps describing the workspace.
      env: { GIT_INDEX_FILE: path.join(tree.hostDir, "index") },
      signal,
    };
    await git.run(["read-tree", `${commit}^{tree}`], at);
    await git.run(["checkout-index", "--all", "--force"], at);
    return await use(tree);
  } finally {
    await removeTree(layout.root, root);
    await tracker.release(record.id);
  }
}

import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import type { ResourceTracker } from "../core/types.js";
import { isCommitId } from "../util/commitId.js";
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
  /** Paths where the tree holds another commit's version instead of its own. */
  readonly overlaid: readonly string[];
}

/** Files to take from another commit, whether it changes, adds or lacks them. */
export interface TreeOverlay {
  readonly from: string;
  covers(file: string): boolean;
}

/** The covered files of a commit: path to `<mode> <object>`. */
async function coveredFiles(
  git: GitRunner,
  commit: string,
  covers: TreeOverlay["covers"],
  at: Parameters<GitRunner["run"]>[1],
): Promise<Map<string, string>> {
  const listed = await git.run(["ls-tree", "-r", "-z", "--full-tree", commit], at);
  const files = new Map<string, string>();
  for (const line of listed.stdout.split("\0")) {
    const entry = /^(\d+) \w+ ([0-9a-f]+)\t(.+)$/su.exec(line);
    const [, mode = "", object = "", file = ""] = entry ?? [];
    if (file !== "" && covers(file)) files.set(file, `${mode} ${object}`);
  }
  return files;
}

/** Puts the overlay's version of every covered file into the index. Returns what differed. */
async function applyOverlay(
  git: GitRunner,
  commit: string,
  overlay: TreeOverlay,
  at: Parameters<GitRunner["run"]>[1],
): Promise<string[]> {
  const covers = (file: string): boolean => overlay.covers(file);
  const own = await coveredFiles(git, commit, covers, at);
  const theirs = await coveredFiles(git, overlay.from, covers, at);
  const lines: string[] = [];
  const changed: string[] = [];
  for (const file of new Set([...own.keys(), ...theirs.keys()])) {
    const wanted = theirs.get(file);
    const present = own.get(file);
    if (wanted === present) continue;
    changed.push(file);
    // Mode 0 removes the entry. Its object id is all zeros, as long as every id of the repository.
    const removal = `0 ${"0".repeat((present ?? "").split(" ")[1]?.length ?? 40)}`;
    lines.push(`${wanted ?? removal}\t${file}\0`);
  }
  if (lines.length > 0) {
    await git.run(["update-index", "-z", "--replace", "--index-info"], {
      ...at,
      stdin: lines.join(""),
    });
  }
  return changed;
}

/**
 * Writes the files of a commit into a new directory, hands it to `use`, and
 * removes it.
 *
 * Invariants:
 * - The files come from the host's sealed git directory, never from the
 *   agent's working tree, so nothing uncommitted or ignored is in them.
 * - With `overlays`, every file one covers is as in that overlay's commit,
 *   including those the commit adds or deletes, and `overlaid` names each
 *   one that differed.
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
    /** Must not cover the same file twice. */
    readonly overlays?: readonly TreeOverlay[];
  },
  use: (tree: CleanTree) => Promise<T>,
): Promise<T> {
  const { git, layout, tracker } = deps;
  const { workspace, commit, signal } = request;
  if (!isCommitId(commit)) throw new TypeError("not a commit id");
  const name = safeDirName("c", randomUUID());
  const root = path.join(layout.jobs, name);
  const dirs = {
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
    for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true });
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const at = {
      cwd: dirs.hostDir,
      gitDir: workspace.gitDir,
      workTree: dirs.repoDir,
      // Its own index: the workspace's index keeps describing the workspace.
      env: { GIT_INDEX_FILE: path.join(dirs.hostDir, "index") },
      signal,
    };
    await git.run(["read-tree", `${commit}^{tree}`], at);
    const overlaid: string[] = [];
    for (const overlay of request.overlays ?? []) {
      overlaid.push(...(await applyOverlay(git, commit, overlay, at)));
    }
    await git.run(["checkout-index", "--all", "--force"], at);
    return await use({ ...dirs, overlaid });
  } finally {
    await removeTree(layout.root, root);
    await tracker.release(record.id);
  }
}

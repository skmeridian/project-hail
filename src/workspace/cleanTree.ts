import { randomUUID } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";

import { shareAgentTree } from "./agentTree.js";
import type { Clock, ResourceTracker } from "../core/types.js";
import { CHECKOUT_OF } from "../core/types.js";
import { assertSealed } from "./agentRepo.js";
import type { GitRunner } from "./git.js";
import { linksLeadingOut } from "./links.js";
import type { WorkRootLayout } from "./paths.js";
import { safeDirName } from "./paths.js";
import { assertFullSha } from "./refs.js";
import { removeTree, withScratch } from "./remove.js";
import type { Workspace } from "./types.js";

/** The commit holds a link that leads out of the copy. Nothing was run in it. */
export class LinkLeadsOutError extends Error {
  /** The path of the link in the commit. Untrusted. */
  readonly link: string;
  constructor(link: string) {
    super("a link in the commit leads out of the copy of its files");
    this.name = "LinkLeadsOutError";
    this.link = link;
  }
}

/** What {@link withCleanTree} needs. */
export interface CleanTreeDeps {
  readonly git: GitRunner;
  readonly layout: Pick<WorkRootLayout, "root" | "jobs">;
  readonly tracker: ResourceTracker;
  readonly clock: Pick<Clock, "now">;
  readonly hostname: string;
  /** Set when commands run as another user: it gets the files, and never the folder that holds them. */
  readonly runAs?: { readonly user: string };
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
  /**
   * Says that a process of the job could not be ended here and may still
   * write. Then the directory is not removed: the janitor takes it away once
   * that process is gone.
   */
  leave(this: void): void;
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

/** The links in the index at `at`: path to target. */
async function linksOf(
  git: GitRunner,
  at: Parameters<GitRunner["run"]>[1],
): Promise<Map<string, string>> {
  const listed = await git.run(["ls-files", "--stage", "-z"], at);
  const found = listed.stdout.split("\0").flatMap((line) => {
    const [, object = "", file = ""] = /^120000 ([0-9a-f]+) \d\t(.+)$/su.exec(line) ?? [];
    return file === "" ? [] : [{ object, file }];
  });
  const links = new Map<string, string>();
  if (found.length === 0) return links;
  const stdin = `${found.map(({ object }) => object).join("\n")}\n`;
  const { stdoutBytes } = await git.run(["cat-file", "--batch"], { ...at, stdin });
  // For each: `<id> blob <size>`, the content, a line feed.
  let from = 0;
  for (const { file } of found) {
    const end = stdoutBytes.indexOf(0x0a, from);
    const size = / blob (\d+)$/u.exec(stdoutBytes.toString("utf8", from, Math.max(from, end)))?.[1];
    if (size === undefined) throw new Error("git could not read a link");
    from = end + 1 + Number(size);
    links.set(file, stdoutBytes.toString("utf8", end + 1, from));
    from += 1;
  }
  return links;
}

/** Throws a {@link LinkLeadsOutError} when the commit a workspace was made at holds a link that leads out of it. */
export async function assertNoLinkOut(
  git: GitRunner,
  { gitDir, hostDir, headSha, path: repoDir }: Workspace,
  signal: AbortSignal,
): Promise<void> {
  const env = { GIT_INDEX_FILE: path.join(hostDir, `index-${randomUUID()}`) };
  const at = { cwd: hostDir, gitDir, env, signal };
  await withScratch([env.GIT_INDEX_FILE], async () => {
    await git.run(["read-tree", `${headSha}^{tree}`], at);
    const links = await linksOf(git, at);
    const [out] = linksLeadingOut(links);
    if (out !== undefined) throw new LinkLeadsOutError(out);
    await assertInside(repoDir, links);
  });
}

/** Throws for a link that leads out, by its target or by what the file system makes of it. */
async function assertInside(repoDir: string, links: ReadonlyMap<string, string>): Promise<void> {
  const root = await realpath(repoDir);
  for (const link of links.keys()) {
    const real = await realpath(path.join(root, ...link.split("/"))).catch(() => null);
    if (real === null || real === root) continue;
    const inside = path.relative(root, real);
    if (inside.split(path.sep)[0] === ".." || path.isAbsolute(inside)) {
      throw new LinkLeadsOutError(link);
    }
  }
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
 * - No link in it leads out of it, those of an overlay included. A commit
 *   with one is refused with a {@link LinkLeadsOutError} and never handed on
 *   without the link: a result would be about other files.
 * - The directory is not inside anything an agent could write: tools that
 *   look for configuration in parent directories find none of the agent's.
 * - It is in the ledger before it exists and is released after it is gone,
 *   whatever `use` does. A failed removal leaves the row for the janitor, and
 *   so does a process that could not be ended ({@link CleanTree.leave}). The
 *   process and the directory have the same owner, so the janitor waits. A
 *   copy that stays counts as a left checkout of the pull request.
 *
 * @param commit the full id of a commit the caller has verified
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
  assertFullSha(commit, "the commit");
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
    meta: { [CHECKOUT_OF]: workspace.threadKey },
  });
  let left = false;
  const leave = (): void => {
    left = true;
  };
  try {
    // Not writable for a group whatever the umask is: an agent user must not swap what is in it.
    await mkdir(root, { recursive: true, mode: 0o750 });
    for (const dir of Object.values(dirs)) await mkdir(dir, { recursive: true, mode: 0o750 });
    await assertSealed(workspace.gitDir, workspace.gitDirSeal);
    const at = {
      cwd: dirs.hostDir,
      gitDir: workspace.gitDir,
      // Its own index: the workspace's index keeps describing the workspace.
      env: { GIT_INDEX_FILE: path.join(dirs.hostDir, "index") },
      signal,
    };
    await git.run(["read-tree", `${commit}^{tree}`], at);
    const overlaid: string[] = [];
    for (const overlay of request.overlays ?? []) {
      overlaid.push(...(await applyOverlay(git, commit, overlay, at)));
    }
    const links = await linksOf(git, at);
    const [out] = linksLeadingOut(links);
    if (out !== undefined) throw new LinkLeadsOutError(out);
    await git.run(["checkout-index", "--all", "--force"], {
      ...at,
      workTree: dirs.repoDir,
    });
    await assertInside(dirs.repoDir, links);
    if (deps.runAs !== undefined) await shareAgentTree(dirs.repoDir);
    return await use({ ...dirs, overlaid, leave });
  } finally {
    let gone = false;
    try {
      if (!left) {
        await removeTree(layout.root, root);
        gone = true;
        await tracker.release(record.id);
      }
    } finally {
      // Nobody uses a copy that stays, so its time is up and `countLeftCheckouts` finds it.
      if (!gone) await tracker.extend(record.id, deps.clock.now()).catch(() => false);
    }
  }
}

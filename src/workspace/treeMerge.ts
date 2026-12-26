/** Merges two commits as git objects. Host git only; the workspace's working tree takes no part in it. */
import { randomBytes } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";

/** The host's git directory. No working tree. */
type Local = Pick<GitRunOptions, "cwd" | "gitDir" | "signal">;

/** A merge that exists as a tree only. */
export interface TreeMerge {
  /** The merged tree. A conflicted file is in it with conflict markers. */
  readonly tree: string;
  /** Empty for a clean merge. */
  readonly conflictedPaths: readonly string[];
}

/** What a merge is made of. */
export interface MergeSides {
  readonly ours: string;
  readonly theirs: string;
  /**
   * The commit whose `.gitattributes` say how files are merged; null for
   * none. Only ever a commit of the base branch.
   */
  readonly attributesFrom: string | null;
}

/**
 * Merges two commits in memory.
 *
 * Attributes a pull request carries, committed or not, have no say in how
 * its files are merged. Git reads them from files in its current directory,
 * so it runs in a new directory that holds those of `attributesFrom` and
 * nothing else. That works the same with every git that can merge this way.
 * A merge driver has no definition in the host's git and is never run.
 *
 * @param local `cwd` is the workspace's host directory; the new directory is made below it.
 */
export async function mergeTrees(
  git: GitRunner,
  local: Local,
  { ours, theirs, attributesFrom }: MergeSides,
): Promise<TreeMerge> {
  const name = `merge-${randomBytes(6).toString("hex")}`;
  const dir = path.join(local.cwd, "tmp", name);
  try {
    await mkdir(dir, { recursive: true });
    const at = { ...local, cwd: dir, workTree: dir, hostWorkTree: true as const };
    if (attributesFrom !== null) await writeAttributes(git, local, dir, attributesFrom);
    const result = await git.run(
      ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs],
      { ...at, okExitCodes: [0, 1] },
    );
    const [tree = "", ...conflicted] = splitOutput(result.stdout, "nul");
    if (tree === "" || (result.exitCode === 0) !== (conflicted.length === 0)) {
      throw new Error("git gave no answer to a merge");
    }
    return { tree, conflictedPaths: [...new Set(conflicted)] };
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(`${dir}.index`, { force: true });
  }
}

/** Writes every `.gitattributes` file of a commit into `dir`, at its own place. */
async function writeAttributes(
  git: GitRunner,
  local: Local,
  dir: string,
  commit: string,
): Promise<void> {
  const listed = await git.run(["ls-tree", "-r", "-z", "--full-tree", commit], local);
  // `<mode> blob <object>\t<path>`. Git does not follow a link there, so none is written.
  const files = splitOutput(listed.stdout, "nul").filter((entry) =>
    /^100\d+ blob [^\t]+\t(?:[^]*\/)?\.gitattributes$/u.test(entry),
  );
  if (files.length === 0) return;
  const at = { ...local, env: { GIT_INDEX_FILE: `${dir}.index` } };
  await git.run(["update-index", "--add", "-z", "--index-info"], {
    ...at,
    stdin: files.map((entry) => `${entry}\0`).join(""),
  });
  await git.run(["checkout-index", "--all", "--quiet"], { ...at, workTree: dir });
}

/**
 * The tree with some files as another commit has them, or null when that
 * commit lacks one of them. `index` is a file name for the scratch index.
 */
export async function takeFiles(
  git: GitRunner,
  local: Local,
  tree: string,
  take: {
    readonly from: string;
    readonly files: readonly string[];
    readonly index: string;
  },
): Promise<string | null> {
  if (take.files.length === 0) return tree;
  const at = {
    ...local,
    env: { GIT_INDEX_FILE: take.index, GIT_LITERAL_PATHSPECS: "1" },
  };
  const listed = await git.run(
    ["ls-tree", "-z", "--full-tree", take.from, "--", ...take.files],
    at,
  );
  // `<mode> blob <object>\t<path>`
  const entries = splitOutput(listed.stdout, "nul").filter((entry) => /^\d+ blob /u.test(entry));
  if (entries.length !== take.files.length) return null;
  await git.run(["read-tree", tree], at);
  await git.run(["update-index", "-z", "--index-info"], {
    ...at,
    stdin: entries.map((entry) => `${entry}\0`).join(""),
  });
  return git.text(["write-tree"], at);
}

/**
 * Brings the working tree and the index from one tree to another. Files that
 * do not differ between the two keep what is not committed in them; a file
 * that differs and holds such work makes this throw, with nothing changed.
 */
export async function moveTree(
  git: GitRunner,
  target: Local & { readonly workTree: string },
  from: string,
  to: string,
): Promise<void> {
  // An index made from a tree knows no file times yet. Exit code 1: some file differs.
  await git.run(["update-index", "-q", "--ignore-submodules", "--refresh"], {
    ...target,
    okExitCodes: [0, 1],
  });
  await git.run(["read-tree", "-m", "-u", from, to], target);
}

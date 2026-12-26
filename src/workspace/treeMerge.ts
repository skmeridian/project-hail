/** Merges two commits as git objects. Host git only; the workspace's working tree takes no part in it. */
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { withScratch } from "./remove.js";

/** The host's git directory. No working tree. */
type Local = Pick<GitRunOptions, "cwd" | "gitDir" | "signal">;

/** A merge that exists as a tree only. */
export interface TreeMerge {
  /** The merged tree. A conflicted file is in it with conflict markers. */
  readonly tree: string;
  /** Empty for a clean merge. */
  readonly conflictedPaths: readonly string[];
  /** What git says about each conflict, such as a file one side deleted. Untrusted: it names paths. */
  readonly account: readonly string[];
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
  return withScratch([dir, `${dir}.index`], async () => {
    await mkdir(dir, { recursive: true });
    const at = { ...local, cwd: dir, workTree: dir, hostWorkTree: true as const };
    if (attributesFrom !== null) await writeAttributes(git, local, dir, attributesFrom);
    const result = await git.run(
      ["merge-tree", "--write-tree", "--name-only", "--messages", "-z", ours, theirs],
      { ...at, okExitCodes: [0, 1] },
    );
    // The tree and the conflicted files, an empty field, then the messages.
    const fields = result.stdout.split("\0");
    const end = fields.indexOf("", 1);
    const [tree = "", ...conflicted] = end === -1 ? fields : fields.slice(0, end);
    if (tree === "" || (result.exitCode === 0) !== (conflicted.length === 0)) {
      throw new Error("git gave no answer to a merge");
    }
    const account = conflicted.length === 0 ? [] : conflictMessages(fields.slice(end + 1));
    return { tree, conflictedPaths: [...new Set(conflicted)], account };
  });
}

/** Each message is a number of paths, those paths, a kind and a text. Only conflicts are kept. */
function conflictMessages(fields: readonly string[]): string[] {
  const found: string[] = [];
  for (let at = 0; at < fields.length;) {
    const kind = at + 1 + Number(fields[at] === "" ? Number.NaN : fields[at]);
    const text = fields[kind + 1];
    if (text === undefined) break;
    if (fields[kind]?.startsWith("CONFLICT") === true) found.push(text.trim());
    at = kind + 2;
  }
  return found;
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

/** The tree `tree` with the content of one of its files replaced by `blob`. The file keeps its mode. */
export async function putBlob(
  git: GitRunner,
  local: Local,
  tree: string,
  put: { readonly file: string; readonly blob: string; readonly index: string },
): Promise<string> {
  const at = { ...local, env: { GIT_INDEX_FILE: put.index, GIT_LITERAL_PATHSPECS: "1" } };
  const listed = await git.run(["ls-tree", "-z", "--full-tree", tree, "--", put.file], at);
  const mode = /^(100\d+) blob /u.exec(listed.stdout)?.[1];
  if (mode === undefined) throw new Error("the tree has no such plain file");
  await git.run(["read-tree", tree], at);
  await git.run(["update-index", "-z", "--index-info"], {
    ...at,
    stdin: `${mode} blob ${put.blob}\t${put.file}\0`,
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

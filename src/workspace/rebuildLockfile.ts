import { lstat } from "node:fs/promises";
import path from "node:path";

import { LinkLeadsOutError, withCleanTree } from "./cleanTree.js";
import type { CleanTree, CleanTreeDeps } from "./cleanTree.js";
import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { stageTree } from "./stage.js";
import { changesToolSettings, settingsToRead } from "./toolSettings.js";
import type { SettingsText } from "./toolSettings.js";
import type { Workspace } from "./types.js";

/** Why there is no rebuilt lockfile. Never holds a path or output: both are untrusted. */
export type NotRebuilt =
  "tool-settings-changed" | "link-leads-out" | "command-failed" | "no-lockfile" | "too-large";

/** What a rebuild made: the blob in the host's git directory, and how many other files it had touched. */
export type RebuildOutcome =
  | { readonly kind: "rebuilt"; readonly blob: string; readonly otherFiles: number }
  | { readonly kind: "not-rebuilt"; readonly why: NotRebuilt };

interface TreeEntry {
  readonly mode: string;
  readonly blob: string;
  readonly size: number;
}

/** Larger settings files are not compared, and a larger lockfile is not taken: a person is asked. */
const MAX_BYTES = 20 * 1024 * 1024;

/** The files of a tree, submodules aside. */
async function entriesOf(
  git: GitRunner,
  at: GitRunOptions,
  tree: string,
): Promise<ReadonlyMap<string, TreeEntry>> {
  const listed = await git.run(["ls-tree", "-r", "-z", "--long", "--full-tree", tree], at);
  const entries = new Map<string, TreeEntry>();
  for (const line of splitOutput(listed.stdout, "nul")) {
    const [, mode, blob, size, file] =
      /^(\d+) blob ([0-9a-f]+) +(\d+)\t([\s\S]+)$/u.exec(line) ?? [];
    if (mode === undefined || blob === undefined || file === undefined) continue;
    entries.set(file, { mode, blob, size: Number(size) });
  }
  return entries;
}

/** The files in which two trees differ. */
async function differing(
  git: GitRunner,
  at: GitRunOptions,
  from: string,
  to: string,
): Promise<string[]> {
  const flags = ["-r", "--no-renames", "--name-only", "-z"];
  return splitOutput((await git.run(["diff-tree", ...flags, from, to], at)).stdout, "nul");
}

/** Whether `merged` holds other tool settings than `base`. What cannot be read counts as a difference. */
async function otherToolSettings(
  git: GitRunner,
  at: GitRunOptions,
  base: string,
  merged: string,
): Promise<boolean> {
  const [before, now] = [await entriesOf(git, at, base), await entriesOf(git, at, merged)];
  const changed = new Set(await differing(git, at, `${base}^{tree}`, merged));
  const wanted = settingsToRead([...new Set([...before.keys(), ...now.keys()])], changed);
  const sizes = wanted.flatMap((file) => [before.get(file)?.size ?? 0, now.get(file)?.size ?? 0]);
  if (sizes.some((size) => size > MAX_BYTES)) return true;
  const textOf = async (entry: TreeEntry | undefined): Promise<string | null> =>
    entry === undefined ? null : (await git.run(["cat-file", "blob", entry.blob], at)).stdout;
  const texts: SettingsText[] = [];
  for (const file of wanted) {
    texts.push({
      path: file,
      base: await textOf(before.get(file)),
      merged: await textOf(now.get(file)),
    });
  }
  const links = [...now].filter(([, { mode }]) => mode === "120000").map(([file]) => file);
  return changesToolSettings({ changed, links, texts });
}

/**
 * Has one lockfile of a merge rebuilt, in a clean copy of the merged files.
 *
 * `run` is given that copy and the directory of the lockfile in it, and says
 * whether the command succeeded.
 *
 * Invariants:
 * - Nothing is run when the merge holds other tool settings than `theirs`,
 *   the commit of the base branch that is merged in: through them the pull
 *   request would decide what the command does. The same holds for a merge
 *   with a link that leads out of the copy.
 * - The command sees no git directory, nothing git ignores and nothing an
 *   agent left outside the merged files.
 * - Only the lockfile is taken, and only as a plain file. Everything else the
 *   command changed goes with the copy, and is counted.
 * - The workspace is not touched: the caller gets the id of a blob, and that
 *   blob is exactly what the command wrote.
 */
export async function rebuildLockfile(
  deps: CleanTreeDeps,
  request: {
    readonly workspace: Workspace;
    /** The tree of the merge, with a lockfile that the command can start from. */
    readonly tree: string;
    /** Repository path of the lockfile. */
    readonly lockfile: string;
    /** The commit of the base branch that is merged in. */
    readonly theirs: string;
    readonly jobId: string;
    readonly signal: AbortSignal;
  },
  run: (copy: CleanTree, cwd: string) => Promise<boolean>,
): Promise<RebuildOutcome> {
  const { git } = deps;
  const { workspace, tree, lockfile, theirs, signal } = request;
  const at = { cwd: workspace.hostDir, gitDir: workspace.gitDir, signal };
  const none = (why: NotRebuilt): RebuildOutcome => ({ kind: "not-rebuilt", why });
  const plainBlob = async (of: string): Promise<string | null> => {
    const entry = (await entriesOf(git, at, of)).get(lockfile);
    return entry?.mode.startsWith("100") === true ? entry.blob : null;
  };
  if ((await plainBlob(tree)) === null) return none("no-lockfile");
  if (await otherToolSettings(git, at, theirs, tree)) return none("tool-settings-changed");
  try {
    return await withCleanTree(deps, { ...request, commit: tree }, async (copy) => {
      const cwd = path.join(copy.repoDir, ...lockfile.split("/").slice(0, -1));
      if (!(await run(copy, cwd))) return none("command-failed");
      // Asked before git reads what the command wrote.
      const written = await lstat(path.join(copy.repoDir, ...lockfile.split("/"))).catch(
        () => null,
      );
      if (written?.isFile() !== true) return none("no-lockfile");
      if (written.size > MAX_BYTES) return none("too-large");
      const { after } = await stageTree(git, {
        ...{ cwd: copy.hostDir, gitDir: workspace.gitDir, workTree: copy.repoDir, signal },
        // The index the copy was written from.
        env: { GIT_INDEX_FILE: path.join(copy.hostDir, "index") },
      });
      const blob = await plainBlob(after);
      if (blob === null) return none("no-lockfile");
      const changed = await differing(git, at, tree, after);
      return {
        ...{ kind: "rebuilt", blob },
        otherFiles: changed.filter((file) => file !== lockfile).length,
      };
    });
  } catch (error) {
    if (error instanceof LinkLeadsOutError) return none("link-leads-out");
    throw error;
  }
}

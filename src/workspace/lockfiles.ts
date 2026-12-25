import path from "node:path";

import { withCleanTree } from "./cleanTree.js";
import type { CleanTree, CleanTreeDeps } from "./cleanTree.js";
import { splitOutput } from "./git.js";
import { changesToolSettings, settingsToRead } from "./toolSettings.js";
import type { Workspace } from "./types.js";

/** Why a rebuilt lockfile was not taken. Never holds a path or output: both are untrusted. */
export type RebuildResult =
  "rebuilt" | "no-lockfile" | "tool-settings-changed" | "command-failed" | "changed-other-files";

interface TreeEntry {
  readonly mode: string;
  readonly blob: string;
  readonly size: number;
}

/** Larger settings files and lockfiles are not compared; a person is asked. */
const MAX_SETTINGS_BYTES = 20 * 1024 * 1024;

/**
 * Rebuilds one lockfile of a merge that is laid out in the workspace.
 *
 * `run` gets the merged files in a clean tree and the directory of the
 * lockfile there, and says whether the command succeeded.
 *
 * Invariants:
 * - The command sees no git directory, nothing git ignores and nothing an
 *   agent left outside the merged files.
 * - Nothing is run when the merge holds other tool settings than the commit
 *   that is merged in (`toolSettings.ts`): through them the pull request would
 *   decide what the command does.
 * - Exactly one file is taken back: the lockfile, as a plain file. When the
 *   command changed, added or deleted any other file git would track, nothing
 *   is taken at all.
 * - The workspace's own index is not touched, so a merge in progress stays
 *   as it is.
 */
export async function rebuildLockfile(
  deps: CleanTreeDeps,
  request: {
    readonly workspace: Workspace;
    /** Repository path of the lockfile. */
    readonly lockfile: string;
    /** The commit that is merged in. */
    readonly theirs: string;
    readonly jobId: string;
    readonly signal: AbortSignal;
  },
  run: (tree: CleanTree, cwd: string) => Promise<boolean>,
): Promise<RebuildResult> {
  const { git } = deps;
  const { workspace, lockfile, signal } = request;
  /** The tree of everything git would track in `workTree`, through an index of its own. */
  const treeOf = async (workTree: string, from: string, index: string): Promise<string> => {
    const at = {
      ...{ cwd: workspace.hostDir, gitDir: workspace.gitDir, workTree, signal },
      env: { GIT_INDEX_FILE: index },
    };
    await git.run(["read-tree", from], at);
    await git.run(["add", "--all"], at);
    return git.text(["write-tree"], at);
  };
  const at = {
    ...{ cwd: workspace.hostDir, gitDir: workspace.gitDir, workTree: workspace.path, signal },
  };
  const changedFiles = async (from: string, to: string): Promise<string[]> => {
    const flags = ["--no-renames", "--no-ext-diff", "--name-only", "-z"];
    return splitOutput((await git.run(["diff", ...flags, from, to], at)).stdout, "nul");
  };
  const isPlainFile = async (tree: string): Promise<boolean> => {
    const listed = await git.run(["ls-tree", "-z", "--full-tree", tree, "--", lockfile], at);
    return /^100(?:644|755) blob /u.test(listed.stdout);
  };
  const entriesOf = async (tree: string): Promise<Map<string, TreeEntry>> => {
    const listed = await git.run(["ls-tree", "-r", "-z", "--long", "--full-tree", tree], at);
    const entries = splitOutput(listed.stdout, "nul").flatMap((line) => {
      const [, mode, blob, size, file] =
        /^(\d+) blob ([0-9a-f]+) +(\d+)\t([\s\S]+)$/u.exec(line) ?? [];
      if (mode === undefined || blob === undefined || file === undefined) return [];
      return [[file, { mode, blob, size: Number(size) }] as const];
    });
    return new Map(entries);
  };
  const otherToolSettings = async (base: string, tree: string): Promise<boolean> => {
    const [before, now] = [await entriesOf(base), await entriesOf(tree)];
    const paths = [...new Set([...before.keys(), ...now.keys()])];
    const changed = new Set(await changedFiles(base, tree));
    const wanted = settingsToRead(paths, changed);
    const sizes = wanted.flatMap((file) => [before.get(file)?.size ?? 0, now.get(file)?.size ?? 0]);
    if (sizes.some((size) => size > MAX_SETTINGS_BYTES)) return true;
    const textOf = async (entry: TreeEntry | undefined): Promise<string | null> =>
      entry === undefined ? null : (await git.run(["cat-file", "blob", entry.blob], at)).stdout;
    const texts = [];
    for (const file of wanted) {
      const [from, to] = [before.get(file), now.get(file)];
      const base = await textOf(from);
      const same = from !== undefined && from.blob === to?.blob;
      texts.push({ path: file, base, merged: same ? base : await textOf(to) });
    }
    const links = [...now].filter(([, { mode }]) => mode === "120000").map(([file]) => file);
    return changesToolSettings({ changed, links, texts });
  };

  const merged = await treeOf(
    workspace.path,
    "HEAD^{tree}",
    path.join(workspace.hostDir, "lockfile-index"),
  );
  if (!(await isPlainFile(merged))) return "no-lockfile";
  if (await otherToolSettings(request.theirs, merged)) return "tool-settings-changed";
  return withCleanTree(deps, { ...request, commit: merged }, async (tree) => {
    const cwd = path.join(tree.repoDir, ...lockfile.split("/").slice(0, -1));
    if (!(await run(tree, cwd))) return "command-failed";
    const after = await treeOf(tree.repoDir, merged, path.join(tree.hostDir, "after-index"));
    if ((await changedFiles(merged, after)).some((file) => file !== lockfile)) {
      return "changed-other-files";
    }
    if (!(await isPlainFile(after))) return "no-lockfile";
    const only = ["--worktree", "--", `:(top,literal)${lockfile}`];
    await git.run(["restore", `--source=${after}`, ...only], at);
    return "rebuilt";
  });
}

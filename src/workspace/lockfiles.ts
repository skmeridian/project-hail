import path from "node:path";

import { withCleanTree } from "./cleanTree.js";
import type { CleanTree, CleanTreeDeps } from "./cleanTree.js";
import { splitOutput } from "./git.js";
import { pathMatcher } from "./glob.js";
import type { Workspace } from "./types.js";

/** Why a rebuilt lockfile was not taken. Never holds a path or output: both are untrusted. */
export type RebuildResult =
  "rebuilt" | "no-lockfile" | "tool-settings-changed" | "command-failed" | "changed-other-files";

/** Files that tell a package manager which program, plugin, hook or registry to use. */
const TOOL_SETTINGS = [
  ...[".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", ".pnpmfile.mjs"],
  ...["**/.yarn/**", "**/.cargo/config", "**/.cargo/config.toml", "**/.bundle/config"],
];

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
 *   that is merged in: through them the pull request would decide what the
 *   command does.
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

  const merged = await treeOf(
    workspace.path,
    "HEAD^{tree}",
    path.join(workspace.hostDir, "lockfile-index"),
  );
  if (!(await isPlainFile(merged))) return "no-lockfile";
  if ((await changedFiles(request.theirs, merged)).some(pathMatcher(TOOL_SETTINGS))) {
    return "tool-settings-changed";
  }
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

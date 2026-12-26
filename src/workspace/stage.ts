/** Puts the files of a working tree into an index, file by file. Host git only. */
import { setTimeout as sleep } from "node:timers/promises";

import { TransientError } from "../core/types.js";
import type { GitRunner, GitRunOptions } from "./git.js";
import { GitError, splitOutput } from "./git.js";
import { countMovedSubmodules } from "./submodules.js";

/** The mode git gives an entry that names a commit of another repository. */
const GITLINK = "160000";

/** Where to stage: the host's git directory, its index, and the working tree to read. */
export type StageTarget = Pick<GitRunOptions, "cwd" | "gitDir" | "env" | "signal"> & {
  readonly workTree: string;
};

/** The same place, for the commands that must not be given the working tree. */
function withoutTree({ cwd, gitDir, env, signal }: StageTarget): GitRunOptions {
  return {
    cwd,
    ...(gitDir === undefined ? {} : { gitDir }),
    ...(env === undefined ? {} : { env }),
    ...(signal === undefined ? {} : { signal }),
  };
}

/** What {@link stageTree} did. */
export interface StagedTree {
  /** The tree of the index before and after. The same id means that nothing changed. */
  readonly before: string;
  readonly after: string;
  /** Repositories inside the working tree that the index does not name. They are left out. */
  readonly nested: number;
  /** Submodules at another commit than the index names. Their entries stay as they were. */
  readonly movedSubmodules: number;
}

/** The waits between the tries to read a file that something still holds, in milliseconds. */
const HELD_WAITS_MS = [100, 200, 400, 800];

/**
 * Stages the files with these names. Git reads just these and walks nothing.
 *
 * A program that was ended a moment ago, or a virus scanner, can hold a file
 * for a while; git then stages nothing. So a failure is tried again, and what
 * is left after that is a transient error.
 */
export async function stageFiles(
  git: GitRunner,
  target: StageTarget,
  files: readonly string[],
): Promise<void> {
  // `--remove`: a file that is gone by now is staged as removed.
  const args = ["update-index", "--add", "--remove", "-z", "--stdin"];
  const stdin = files.map((file) => `${file}\0`).join("");
  for (let no = 0; ; no += 1) {
    try {
      await git.run(args, { ...target, stdin });
      return;
    } catch (error) {
      // Without an exit code git was ended or never started: no answer about a file.
      if (!(error instanceof GitError) || error.exitCode === null) throw error;
      const wait = HELD_WAITS_MS[no];
      if (wait === undefined) {
        throw new TransientError("files of the working tree could not be staged", { cause: error });
      }
      await sleep(wait);
    }
  }
}

/** The files of a working tree that differ from the index. */
interface TreeChanges {
  /** Changed or new files and links, to be read from the tree. */
  readonly present: readonly string[];
  /** Files the index names that are gone, or that a directory has replaced. */
  readonly gone: readonly string[];
  readonly nested: number;
}

/**
 * Reads `git diff-files --raw -z`. A file that another repository has
 * replaced counts as gone and as nested. Pure.
 */
export function parseDiffFiles(text: string): TreeChanges {
  const parts = splitOutput(text, "nul");
  const present: string[] = [];
  const gone: string[] = [];
  let nested = 0;
  for (let at = 0; at < parts.length; at += 2) {
    const [, mode = "", , , status = ""] = (parts[at] ?? "").split(" ");
    const file = parts[at + 1];
    if (file === undefined || status === "") throw new Error("git named a change no path");
    if (mode === GITLINK) nested += 1;
    if (status === "D" || mode === GITLINK) gone.push(file);
    else present.push(file);
  }
  return { present, gone, nested };
}

/**
 * Lists what differs from the index, ignored files aside, without entering a
 * repository that lies in the tree. Git ends the name of such a one in
 * `others` with a slash and does not list what is in it.
 */
export async function readDifferences(
  git: GitRunner,
  target: StageTarget,
): Promise<{ readonly changed: TreeChanges; readonly others: readonly string[] }> {
  // Exit code 1 says that some file differs, which the next command names.
  await git.run(["update-index", "-q", "--ignore-submodules", "--refresh"], {
    ...target,
    okExitCodes: [0, 1],
  });
  const changed = parseDiffFiles(
    (
      await git.run(
        ["diff-files", "--raw", "-z", "--no-renames", "--ignore-submodules=all"],
        target,
      )
    ).stdout,
  );
  const others = splitOutput(
    (await git.run(["ls-files", "--others", "--exclude-standard", "-z"], target)).stdout,
    "nul",
  );
  return { changed, others };
}

async function readChanges(git: GitRunner, target: StageTarget): Promise<TreeChanges> {
  const { changed, others } = await readDifferences(git, target);
  const files = others.filter((name) => !name.endsWith("/"));
  return {
    present: [...changed.present, ...files],
    gone: changed.gone,
    nested: changed.nested + others.length - files.length,
  };
}

/** Whether the working tree holds exactly what the index says, ignored files aside. */
export async function matchesIndex(git: GitRunner, target: StageTarget): Promise<boolean> {
  const { present, gone, nested } = await readChanges(git, target);
  return present.length + gone.length + nested === 0;
}

/**
 * Stages every changed, new and removed file of the working tree.
 *
 * Invariants:
 * - The host names each file itself; git is never asked to walk the tree and
 *   stage what it finds. So no repository inside the tree is opened, and no
 *   program that one names is started.
 * - An entry for a submodule stays as it was. A repository the index does not
 *   name is left out. Should one take a file's place while files are staged,
 *   this throws.
 * - Names are data: they are passed on standard input, separated by NUL, and
 *   are never read as options or patterns.
 * - A link is staged as a link. A file below one is not read.
 * - No filter runs, since the host's git has none. Line endings follow the
 *   repository's attributes, as for any commit.
 */
export async function stageTree(git: GitRunner, target: StageTarget): Promise<StagedTree> {
  const index = withoutTree(target);
  const before = await git.text(["write-tree"], index);
  const { present, gone, nested } = await readChanges(git, target);
  // Removed first: a file may have given way to a directory of the same name, or the reverse.
  if (gone.length > 0) {
    await git.run(["update-index", "--force-remove", "-z", "--stdin"], {
      ...target,
      stdin: gone.map((name) => `${name}\0`).join(""),
    });
  }
  if (present.length > 0) await stageFiles(git, target, present);
  const after = await git.text(["write-tree"], index);
  const staged = await git.run(
    ["diff-tree", "-r", "--raw", "-z", "--no-renames", before, after],
    index,
  );
  if (parseDiffFiles(staged.stdout).nested > 0) {
    throw new Error("a repository took the place of a file while files were staged");
  }
  const movedSubmodules = await countMovedSubmodules(git, index, target.workTree);
  return { before, after, nested, movedSubmodules };
}

/**
 * How many files or whole directories the working tree hides through ignore
 * rules that `commit` does not have. They are never staged; a caller that
 * finds nothing to commit can say why.
 */
export async function countNewlyIgnored(
  git: GitRunner,
  target: StageTarget,
  commit: string,
): Promise<number> {
  const plain = withoutTree(target);
  const listed = await git.run(
    ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"],
    target,
  );
  if (listed.stdout === "") return 0;
  const { stdout } = await git.run(["check-ignore", "--verbose", "--no-index", "-z", "--stdin"], {
    ...target,
    stdin: listed.stdout,
    okExitCodes: [0, 1],
  });
  const fields = stdout.split("\0");
  const known = new Map<string, ReadonlySet<string>>();
  let count = 0;
  // Four fields for each file: the file with the rule, its line, the rule, the ignored name.
  for (let at = 0; at + 3 < fields.length; at += 4) {
    const source = fields[at] ?? "";
    const rule = fields[at + 2] ?? "";
    // The host's own list is no part of the change.
    if (!source.endsWith(".gitignore")) continue;
    let rules = known.get(source);
    if (rules === undefined) {
      const old = await git.run(["cat-file", "blob", `${commit}:${source}`], {
        ...plain,
        okExitCodes: [0, 128],
      });
      const lines = old.exitCode === 0 ? old.stdout.split(/\r?\n/u) : [];
      rules = new Set(lines.map((line) => line.trimEnd()));
      known.set(source, rules);
    }
    if (!rules.has(rule)) count += 1;
  }
  return count;
}

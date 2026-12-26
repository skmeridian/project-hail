/** A conflicted merge that somebody settles in the working tree: what is told about it, and whether it is settled. */
import type { MergedPair } from "./conflict.js";
import { holdsMarkers } from "./conflict.js";
import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import type { ConflictedFile, UnresolvedReason } from "./types.js";

/** A merge of two commits that git could not finish, as the host remembers it. */
export interface OpenMerge extends MergedPair {
  /** Git's own merge, with markers in the conflicted files. */
  readonly tree: string;
  readonly conflictedPaths: readonly string[];
  /** The lockfiles the host rebuilds, whether or not they conflict. */
  readonly lockfiles: readonly string[];
}

/** The conflicts somebody has to settle, each with the text git left. */
export async function readConflicts(
  git: GitRunner,
  at: GitRunOptions,
  merge: OpenMerge,
): Promise<ConflictedFile[]> {
  const files: ConflictedFile[] = [];
  for (const path of toSettle(merge)) {
    files.push({ path, text: await conflictText(git, at, merge, path) });
  }
  return files;
}

/** What the tree somebody left says about the merge. */
export interface Settlement {
  /** Why it does not settle the merge; empty when it does. */
  readonly reasons: readonly UnresolvedReason[];
  /** The conflicts, lockfiles aside, that are still exactly what git left. */
  readonly untouched: readonly string[];
}

/**
 * Whether the tree `resolved` settles the merge.
 *
 * Invariant: only the conflicted files and the lockfiles may differ from
 * git's own merge. A conflicted file that is not text is never settled here,
 * whatever the tree holds: nothing would prove that somebody chose a side.
 */
export async function readSettlement(
  git: GitRunner,
  at: GitRunOptions,
  merge: OpenMerge,
  resolved: string,
): Promise<Settlement> {
  const reasons = new Set<UnresolvedReason>();
  const names = ["diff-tree", "-r", "--name-only", "--no-renames", "-z", merge.tree, resolved];
  const allowed = new Set([...merge.conflictedPaths, ...merge.lockfiles]);
  const changed = splitOutput((await git.run(names, at)).stdout, "nul");
  if (changed.some((file) => !allowed.has(file))) reasons.add("outside-conflict");
  for (const file of toSettle(merge)) {
    const merged = await conflictText(git, at, merge, file);
    const text = await textAt(git, at, resolved, file);
    if (merged === null || text === null) {
      reasons.add("not-text");
      continue;
    }
    // The conflict was settled by deleting the file.
    if (text === undefined) continue;
    const sides = [
      (await textAt(git, at, merge.ours, file)) ?? "",
      (await textAt(git, at, merge.theirs, file)) ?? "",
    ];
    if (holdsMarkers(text, { merged, sides }, merge)) reasons.add("markers-left");
  }
  const untouched = toSettle(merge).filter((file) => !changed.includes(file));
  return { reasons: [...reasons], untouched };
}

const toSettle = ({ conflictedPaths, lockfiles }: OpenMerge): string[] =>
  conflictedPaths.filter((file) => !lockfiles.includes(file));

/** A conflicted file as git merged it; null unless it is there and it and both sides are text. */
async function conflictText(
  git: GitRunner,
  at: GitRunOptions,
  { tree, ours, theirs }: OpenMerge,
  file: string,
): Promise<string | null> {
  for (const side of [ours, theirs]) {
    if ((await textAt(git, at, side, file)) === null) return null;
  }
  return (await textAt(git, at, tree, file)) ?? null;
}

/** A regular text file of a tree; null when it is binary, a link or a submodule, undefined when absent. */
async function textAt(
  git: GitRunner,
  at: GitRunOptions,
  tree: string,
  file: string,
): Promise<string | null | undefined> {
  const listed = await git.run(["ls-tree", "-z", "--full-tree", tree, "--", file], {
    ...at,
    env: { GIT_LITERAL_PATHSPECS: "1" },
  });
  if (listed.stdout === "") return undefined;
  const [mode = "", kind = "", blob = ""] = listed.stdout.split(/\s/u);
  if (kind !== "blob" || mode === "120000") return null;
  const { stdoutBytes } = await git.run(["cat-file", "blob", blob], at);
  return stdoutBytes.includes(0) ? null : stdoutBytes.toString("utf8");
}

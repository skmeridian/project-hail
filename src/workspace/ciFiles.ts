import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { assertFullSha } from "./refs.js";
import { isFile, listTree } from "./scanTrees.js";

/** Largest file that is read. */
const MAX_FILE_BYTES = 512 * 1024;
/** Most CI definitions that are read. */
const MAX_DEFINITIONS = 500;

/** What decides whether a pull request touches a script that CI calls. */
export interface CiFiles {
  /** Every path that differs between the merge base and the head. A renamed file counts at both paths. */
  readonly changed: readonly string[];
  /** The CI definitions as they are on the base branch now. */
  readonly definitions: readonly { readonly path: string; readonly text: string }[];
  /** The manifest before and after the change, null where it is no regular file. Absent when it did not change. */
  readonly manifest?: { readonly before: string | null; readonly after: string | null };
}

/** Thrown when there is more to read than this module reads. */
export class CiFilesError extends Error {
  override readonly name = "CiFilesError";
}

/**
 * Reads the changed paths of a pull request and the CI definitions of its
 * base branch from the host's git directory.
 *
 * Invariants:
 * - The definitions come from `base` alone, so a pull request cannot take a
 *   script off the list that judges it.
 * - All of it or an error, never a part.
 *
 * @param manifestPath the one file that is also read before and after the change
 * @throws when git fails, or there are too many or too large files
 */
export async function readCiFiles(
  git: GitRunner,
  local: Pick<GitRunOptions, "cwd" | "gitDir" | "signal">,
  { base, head }: { readonly base: string; readonly head: string },
  isDefinition: (file: string) => boolean,
  manifestPath: string,
): Promise<CiFiles> {
  for (const sha of [base, head]) assertFullSha(sha, "a scanned commit");
  const mergeBase = await git.text(["merge-base", base, head], local);
  const compare = ["diff-tree", "-r", "-z", "--name-only", "--no-renames", mergeBase, head];
  const changed = splitOutput((await git.run(compare, local)).stdout, "nul");
  const files = (await listTree(git, local, base)).filter(
    (entry) => isFile(entry) && isDefinition(entry.path),
  );
  if (files.length > MAX_DEFINITIONS) throw new CiFilesError("too many CI definitions to read");
  const textOf = async (sha: string): Promise<string> => {
    // The size first: output that is cut off must not pass for a whole file.
    const size = Number(await git.text(["cat-file", "-s", sha], local));
    if (!(size <= MAX_FILE_BYTES)) throw new CiFilesError("a file is too large to read");
    return (await git.run(["cat-file", "blob", sha], local)).stdout;
  };
  const definitions: { path: string; text: string }[] = [];
  for (const { path, sha } of files) definitions.push({ path, text: await textOf(sha) });
  if (!changed.includes(manifestPath)) return { changed, definitions };
  const manifestAt = async (commit: string): Promise<string | null> => {
    const tree = await listTree(git, local, commit);
    const entry = tree.find(({ path }) => path === manifestPath);
    return entry !== undefined && isFile(entry) ? textOf(entry.sha) : null;
  };
  const manifest = { before: await manifestAt(mergeBase), after: await manifestAt(head) };
  return { changed, definitions, manifest };
}

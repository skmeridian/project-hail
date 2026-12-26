/** Tells a change that is plainly missing from one that can have been moved or rewritten. Host git only. */
import type { GitRunner, GitRunOptions } from "./git.js";
import { entryAt, HOW, linesAt } from "./lostBase.js";
import type { Sides } from "./lostBase.js";

/** Lines that say something: without a letter or a digit, such as a lone bracket, a line is found everywhere. */
export const telling = (lines: readonly string[]): string[] =>
  lines.map((line) => line.trim()).filter((line) => /[\p{L}\p{N}]/u.test(line));

/** The lines a patch adds, without their marks. */
const addedLines = (patch: string): string[] =>
  patch
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++ "))
    .map((line) => line.slice(1));

/** The telling lines that the base's change added to a file. */
export async function linesAdded(
  git: GitRunner,
  at: GitRunOptions,
  { point, merged }: Pick<Sides, "point" | "merged">,
  path: string,
): Promise<readonly string[]> {
  const { stdout } = await git.run(["diff", "-U0", ...HOW, point, merged, "--", path], at);
  return telling(addedLines(stdout));
}

/**
 * Whether a change of the base that was not found in a file is plainly gone.
 * Otherwise it is a guess: the file can have been moved or rewritten with it.
 * `newHead` is the head that is asked about, `remoteHead` the branch's side
 * of the merge.
 *
 * "Elsewhere" are the lines the pull request adds to the base anywhere, and
 * the file itself. Lines are compared without the white space around them,
 * and only those with a letter or a digit.
 *
 * - The file is exactly what the branch had before the merge, or the base
 *   added it and it is missing: plain, unless every line the base added to it
 *   is elsewhere. A change that added no such line (it only removed some, or
 *   the file is binary) is plain.
 * - The file was changed since, or deleted: plain only when the base added
 *   such lines and none of them is elsewhere.
 */
export async function isPlainlyGone(
  git: GitRunner,
  at: GitRunOptions,
  { point, merged, remoteHead, newHead, baseTip }: Sides & { readonly baseTip: string },
  path: string,
): Promise<boolean> {
  const now = await entryAt(git, at, newHead, path);
  const isOld = now !== "" && now === (await entryAt(git, at, remoteHead, path));
  const isMissing = now === "" && (await entryAt(git, at, point, path)) === "";
  const untouched = isOld || isMissing;

  const lines = await linesAdded(git, at, { point, merged }, path);
  if (lines.length === 0) return untouched;
  const { stdout: from } = await git.run(["merge-base", baseTip, newHead], at);
  const { stdout: own } = await git.run(["diff", "-U0", ...HOW, from.trim(), newHead, "--"], at);
  const here = (await linesAt(git, at, newHead, path)) ?? [];
  const elsewhere = new Set(telling([...addedLines(own), ...here]));
  return untouched
    ? !lines.every((line) => elsewhere.has(line))
    : !lines.some((line) => elsewhere.has(line));
}

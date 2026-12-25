import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { assertFullSha } from "./refs.js";

/** A history that cannot be shown commit by commit. It is not "nothing was added". */
export class HistoryUnreadableError extends Error {
  constructor(problem: string) {
    super(`the history cannot be read: ${problem}`);
    this.name = "HistoryUnreadableError";
  }
}

/**
 * What every commit reachable from `head` and not from `base` adds, as one
 * text: `commit <id>`, then that commit's unified diff without context.
 *
 * Invariants:
 * - Every commit is shown on its own, so content that one commit adds and a
 *   later one removes is there: it stays readable in the pull request.
 * - Every file is shown as text. No attribute, driver or configuration in
 *   the repository can hide one.
 * - A merge commit shows only what the person who made it added beyond the
 *   automatic merge of its parents, so the base's own content is not blamed
 *   on the change. Git cannot do that for a merge of more than two parents;
 *   such a commit is an error, never skipped.
 * - The whole text or an error: git's output limit and time limit both throw.
 */
export async function readHistory(
  git: GitRunner,
  local: Pick<GitRunOptions, "cwd" | "gitDir" | "workTree" | "signal">,
  base: string,
  head: string,
): Promise<string> {
  assertFullSha(base, "the base commit");
  assertFullSha(head, "the head commit");
  const range = `${base}..${head}`;
  const octopus = await git.run(["rev-list", "--max-count=1", "--min-parents=3", range], local);
  if (splitOutput(octopus.stdout, "line").length > 0) {
    throw new HistoryUnreadableError("a commit merges more than two parents");
  }
  const log = await git.run(
    [
      ...["log", "--format=commit %H", "--patch", "--root", "--diff-merges=remerge"],
      ...["--no-renames", "--no-ext-diff", "--no-textconv", "--no-color", "--text", "--unified=0"],
      ...["--no-show-signature", "--no-notes", "--no-decorate", "--no-relative"],
      ...["--submodule=short", "--ignore-submodules=none", "--no-indent-heuristic"],
      ...["--src-prefix=a/", "--dst-prefix=b/", range, "--"],
    ],
    local,
  );
  return log.stdout;
}

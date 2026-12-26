import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import { assertFullSha } from "./refs.js";

/**
 * The largest commit object that is shown, message and all headers together.
 * A longer one is no message. It is named as left out, never cut.
 */
export const MAX_COMMIT_OBJECT_BYTES = 64 * 1024;

/** A history that cannot be shown commit by commit. It is not "nothing was added". */
export class HistoryUnreadableError extends Error {
  constructor(problem: string) {
    super(`the history cannot be read: ${problem}`);
    this.name = "HistoryUnreadableError";
  }
}

type Local = Pick<GitRunOptions, "cwd" | "gitDir" | "workTree" | "signal">;

/**
 * The commit objects of `range` as they are stored: names, e-mail addresses,
 * every extra header and the message. Each is `commit-object <id> <lines>`
 * and then that many lines, so nothing a message holds can end it early.
 */
async function readCommitObjects(git: GitRunner, local: Local, range: string): Promise<string> {
  const listed = splitOutput((await git.run(["rev-list", range], local)).stdout, "line");
  if (listed.length === 0) return "";
  const stdin = `${listed.join("\n")}\n`;
  const checked = await git.run(["cat-file", "--batch-check"], { ...local, stdin });
  const sizes = splitOutput(checked.stdout, "line").map((line, index) => {
    const [id, type, size] = line.split(" ");
    if (id !== listed[index] || type !== "commit" || !/^\d+$/u.test(size ?? "")) {
      throw new HistoryUnreadableError("a commit object could not be found");
    }
    return { id, bytes: Number(size) };
  });
  if (sizes.length !== listed.length)
    throw new HistoryUnreadableError("a commit object is missing");
  const fits = sizes.filter(({ bytes }) => bytes <= MAX_COMMIT_OBJECT_BYTES);
  const left = sizes.filter(({ bytes }) => bytes > MAX_COMMIT_OBJECT_BYTES);
  let text = left.map(({ id }) => `commit-object ${id} too-long\n`).join("");
  if (fits.length === 0) return text;
  const { stdoutBytes: all } = await git.run(["cat-file", "--batch"], {
    ...local,
    stdin: `${fits.map(({ id }) => id).join("\n")}\n`,
  });
  let at = 0;
  for (const { id, bytes } of fits) {
    const start = at + Buffer.byteLength(`${id} commit ${String(bytes)}\n`);
    const end = start + bytes;
    const header = all.subarray(at, start).toString("latin1");
    if (header !== `${id} commit ${String(bytes)}\n` || all.length <= end) {
      throw new HistoryUnreadableError("a commit object could not be read whole");
    }
    const lines = all.subarray(start, end).toString("utf8").split("\n");
    text += `commit-object ${id} ${String(lines.length)}\n${lines.join("\n")}\n`;
    at = end + 1;
  }
  return text;
}

/**
 * What every commit reachable from `head` and not from `base` brings, as one
 * text: first each commit object as it is stored (`commit-object <id>
 * <lines>`), then for each commit `commit <id>` and its unified diff without
 * context. `parts: "diffs"` leaves the objects out.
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
 * - A commit object is shown whole or, above {@link MAX_COMMIT_OBJECT_BYTES},
 *   as `commit-object <id> too-long`, which a scan must take for "not read".
 * - The whole text or an error: git's output limit and time limit both throw.
 */
export async function readHistory(
  git: GitRunner,
  local: Local,
  base: string,
  head: string,
  parts: "objects-and-diffs" | "diffs" = "objects-and-diffs",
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
  const objects = parts === "diffs" ? "" : await readCommitObjects(git, local, range);
  return objects + log.stdout;
}

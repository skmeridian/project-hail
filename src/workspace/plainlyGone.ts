/**
 * Tells a change that is plainly missing from one that can have been moved or
 * rewritten, and returns how many of its lines were found. Host git only.
 * The decision itself is {@link decidePlainly}, which does not call git.
 */
import type { GitRunner, GitRunOptions } from "./git.js";
import { entryAt, HOW, linesAt } from "./lostBase.js";
import type { Sides } from "./lostBase.js";

/**
 * Where a guess starts. First guesses, to be looked at again after some weeks
 * of real use. From `many` distinctive added lines, at least `half` of them
 * elsewhere is a guess; below that, only when every one of them is.
 */
export const PLAIN_RULE = { many: 3, half: 1 / 2 } as const;

/** How much unfound text is kept. The lines are untrusted. */
export const MISSING_SHOWN = { lines: 10, chars: 200 } as const;

/**
 * How many lines of one file's change are looked up, added and removed lines
 * each. git compares every one with every line of the repository, so without
 * a bound a generated file would take minutes. A longer change is judged by
 * lines picked evenly from all of it.
 */
export const LOOKED_UP = 250;

/** At most `most` of `items`, spread evenly over all of them, in their order. */
export const spread = <T>(items: readonly T[], most: number): readonly T[] =>
  items.length <= most
    ? items
    : items.filter(
        (_, index) =>
          Math.floor((index * most) / items.length) !==
          Math.floor(((index - 1) * most) / items.length),
      );

const TOKEN = /[\p{L}\p{N}]/u;

/** Lines that say something: without a letter or a digit, such as a lone bracket, a line is found everywhere. */
export const telling = (lines: readonly string[]): string[] =>
  lines.map((line) => line.trim()).filter((line) => TOKEN.test(line));

/** One changed line, as the file has it and trimmed for comparison. */
export interface ChangedLine {
  readonly text: string;
  readonly trimmed: string;
}

/** What {@link decidePlainly} needs, and nothing it would have to ask git. */
export interface PlainFacts {
  /** Distinctive added lines, in the order the base has them. */
  readonly added: readonly ChangedLine[];
  /** Which of those trimmed lines stand elsewhere. */
  readonly foundLines: ReadonlySet<string>;
  /**
   * A distinctive removed line stands among the lines the pull request adds
   * in one of the one or two files that hold most of the added lines.
   */
  readonly removedStands: boolean;
  /** The file is exactly what the branch had, or the base added it and it is missing. */
  readonly untouched: boolean;
}

/** The decision and the evidence that goes with it. `missing` is already bounded. */
export interface PlainDecision {
  readonly plainly: boolean;
  readonly found: number;
  readonly distinctive: number;
  readonly missing: readonly string[];
  /** Set only when the lookup stopped early: this many of `lines` were compared. */
  readonly compared?: number;
  /** Distinctive added lines before {@link LOOKED_UP}. */
  readonly lines?: number;
}

const boundMissing = (lines: readonly string[]): string[] =>
  lines.slice(0, MISSING_SHOWN.lines).map((line) => line.slice(0, MISSING_SHOWN.chars));

/**
 * Plainly gone, or only a guess.
 *
 * - Three or more distinctive added lines: at least half of them elsewhere is
 *   a guess, and fewer is plainly gone.
 * - One or two: plainly gone unless every one of them is elsewhere.
 * - None: plainly gone when `untouched`, and a guess otherwise.
 * - A distinctive removed line in one of those files is plainly gone even
 *   when the added lines were found.
 */
export function decidePlainly(facts: PlainFacts): PlainDecision {
  const distinctive = facts.added.length;
  const found = facts.added.filter((line) => facts.foundLines.has(line.trimmed)).length;
  const missing = boundMissing(
    facts.added.filter((line) => !facts.foundLines.has(line.trimmed)).map((line) => line.text),
  );
  if (distinctive === 0) return { plainly: facts.untouched, found: 0, distinctive: 0, missing: [] };
  const guess =
    !facts.removedStands &&
    (distinctive < PLAIN_RULE.many
      ? found === distinctive
      : found / distinctive >= PLAIN_RULE.half);
  return { plainly: !guess, found, distinctive, missing };
}

/** Lines that occur once and hold a letter or a digit. A repeated line is not distinctive. */
const notable = (lines: readonly ChangedLine[]): ChangedLine[] => {
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line.trimmed, (counts.get(line.trimmed) ?? 0) + 1);
  return lines.filter((line) => TOKEN.test(line.trimmed) && counts.get(line.trimmed) === 1);
};

/**
 * Distinctive lines of one change. An added line is distinctive when it does
 * not stand anywhere in the tree it was added to; a removed line, which stands
 * there by nature, when it stands exactly once. `standing` counts trimmed
 * whole lines in that tree.
 */
export function distinctiveLines(
  added: readonly ChangedLine[],
  removed: readonly ChangedLine[],
  standing: ReadonlyMap<string, number>,
): { readonly added: readonly ChangedLine[]; readonly removed: readonly string[] } {
  return {
    added: notable(added).filter((line) => (standing.get(line.trimmed) ?? 0) === 0),
    removed: notable(removed)
      .filter((line) => (standing.get(line.trimmed) ?? 0) === 1)
      .map((line) => line.trimmed),
  };
}

/** The one or two paths that hold the most of `wanted`. A tie breaks by path, so the choice is stable. */
export function holdersOf(
  byFile: ReadonlyMap<string, ReadonlySet<string>>,
  wanted: ReadonlySet<string>,
): readonly string[] {
  return [...byFile.entries()]
    .map(([path, lines]) => ({
      path,
      holds: [...wanted].filter((line) => lines.has(line)).length,
    }))
    .filter((file) => file.holds > 0)
    .sort((a, b) => b.holds - a.holds || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, 2)
    .map((file) => file.path);
}

const NAMED_ESCAPE: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  t: 9,
  n: 10,
  v: 11,
  f: 12,
  r: 13,
  "\\": 92,
  '"': 34,
};

/** A path git printed in quotes. High bytes are octal, one byte at a time, then UTF-8. */
const unquoteGit = (token: string): string => {
  const body = token.endsWith('"') ? token.slice(1, -1) : token.slice(1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i += 1) {
    const char = body[i];
    if (char !== "\\") {
      bytes.push(body.charCodeAt(i));
      continue;
    }
    const next = body[i + 1];
    if (next === undefined) break;
    const named = NAMED_ESCAPE[next];
    if (named !== undefined) {
      bytes.push(named);
      i += 1;
      continue;
    }
    const octal = /^[0-7]{1,3}/u.exec(body.slice(i + 1));
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += octal[0].length;
      continue;
    }
    bytes.push(next.charCodeAt(0));
    i += 1;
  }
  return Buffer.from(bytes).toString("utf8");
};

/** The new-side path of a `+++` header, or null for `/dev/null`. A quoted path is unquoted. */
const newSidePath = (header: string): string | null => {
  const token = header.split("\t")[0] ?? "";
  if (token.length === 0 || token === "/dev/null") return null;
  const text = token.startsWith('"') ? unquoteGit(token) : token;
  if (text === "/dev/null") return null;
  return text.startsWith("b/") ? text.slice(2) : text;
};

const lineOf = (raw: string): ChangedLine => {
  const text = raw.replace(/\r$/u, "");
  return { text, trimmed: text.trim() };
};

/** Added and removed lines of one file's diff. Headers are not lines of the file. */
export function changedLines(patch: string): {
  readonly added: readonly ChangedLine[];
  readonly removed: readonly ChangedLine[];
} {
  const added: ChangedLine[] = [];
  const removed: ChangedLine[] = [];
  let inHunk = false;
  for (const raw of patch.split(/\r?\n/u)) {
    if (raw.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (raw.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk || (raw[0] !== "+" && raw[0] !== "-")) continue;
    (raw[0] === "+" ? added : removed).push(lineOf(raw.slice(1)));
  }
  return { added, removed };
}

/**
 * Trimmed lines a diff adds, per new-side path. A line counts once in a file.
 * Paths git quoted, including ones with odd characters, are read back whole.
 */
export function addedByFile(patch: string): Map<string, Set<string>> {
  const byFile = new Map<string, Set<string>>();
  let path: string | null = null;
  let inHunk = false;
  for (const raw of patch.split(/\r?\n/u)) {
    if (raw.startsWith("diff --git ")) {
      path = null;
      inHunk = false;
      continue;
    }
    if (raw.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      path = newSidePath(raw.slice(4));
      continue;
    }
    if (!inHunk || path === null || raw[0] !== "+") continue;
    const trimmed = lineOf(raw.slice(1)).trimmed;
    if (trimmed.length === 0) continue;
    const lines = byFile.get(path) ?? new Set<string>();
    lines.add(trimmed);
    byFile.set(path, lines);
  }
  return byFile;
}

/** The telling lines that the base's change added to a file. */
export async function linesAdded(
  git: GitRunner,
  at: GitRunOptions,
  { point, merged }: Pick<Sides, "point" | "merged">,
  path: string,
): Promise<readonly string[]> {
  const { stdout } = await git.run(["diff", "-U0", ...HOW, point, merged, "--", path], at);
  return telling(changedLines(stdout).added.map((line) => line.text));
}

/**
 * How often each trimmed line stands as a whole line in `commit`. One call
 * for every line: exit code 1 means none were found, and any other failure
 * throws. The patterns go in on stdin, so a line is never an argument. `-w`
 * loses no whole line and keeps a line of one letter from printing nearly
 * the whole repository, which would pass the limit on output.
 */
async function countStanding(
  git: GitRunner,
  at: GitRunOptions,
  commit: string,
  patterns: readonly string[],
): Promise<ReadonlyMap<string, number>> {
  const unique = [...new Set(patterns.filter((line) => line.length > 0))];
  if (unique.length === 0) return new Map();
  const wanted = new Set(unique);
  const found = await git.run(["grep", "-F", "-w", "-h", "-f", "-", commit, "--"], {
    ...at,
    stdin: `${unique.join("\n")}\n`,
    okExitCodes: [0, 1],
  });
  const counts = new Map<string, number>();
  if (found.exitCode === 1) return counts;
  for (const line of found.stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (wanted.has(trimmed)) counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
  }
  return counts;
}

/** Lines the pull request adds to the base, trimmed, per file. One diff for the whole range. */
export async function linesThePullRequestAdds(
  git: GitRunner,
  at: GitRunOptions,
  baseTip: string,
  head: string,
): Promise<ReadonlyMap<string, ReadonlySet<string>>> {
  const from = await git.text(["merge-base", baseTip, head], at);
  const { stdout } = await git.run(["diff", "-U0", ...HOW, from, head, "--"], at);
  return addedByFile(stdout);
}

/**
 * Whether the base's change of `path` (`point`..`merged`) is plainly gone
 * from `newHead`, and the evidence either way.
 *
 * Elsewhere is only the lines the pull request adds, and only in the one or
 * two files that hold most of the distinctive added lines, plus the lines of
 * this file when it was changed since `merge`. A git failure or a timeout
 * throws: it is no answer.
 */
export async function readPlainlyGone(
  git: GitRunner,
  at: GitRunOptions,
  where: Pick<Sides, "point" | "merged" | "remoteHead" | "newHead"> & { readonly merge: string },
  path: string,
  addedByPullRequest: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<PlainDecision> {
  const { point, merged, remoteHead, newHead, merge } = where;
  const patch = (await git.run(["diff", "-U0", ...HOW, point, merged, "--", path], at)).stdout;
  const changed = changedLines(patch);
  const notableAdded = notable(changed.added);
  const added = spread(notableAdded, LOOKED_UP);
  const removed = spread(notable(changed.removed), LOOKED_UP);
  const lookedUp = [...added, ...removed].map((line) => line.trimmed);
  const standing = await countStanding(git, at, point, lookedUp);
  const lines = distinctiveLines(added, removed, standing);
  const wanted = new Set(lines.added.map((line) => line.trimmed));
  const holders = holdersOf(addedByPullRequest, wanted);
  const foundLines = new Set<string>();
  const take = (there: ReadonlySet<string> | undefined): void => {
    if (there === undefined) return;
    for (const line of wanted) if (there.has(line)) foundLines.add(line);
  };
  for (const file of holders) take(addedByPullRequest.get(file));
  const now = await entryAt(git, at, newHead, path);
  // The merge result is what was lost. Only a later edit of this file can have put the lines back.
  if (now !== (await entryAt(git, at, merge, path))) {
    const own = new Set(((await linesAt(git, at, newHead, path)) ?? []).map((line) => line.trim()));
    take(own);
  }
  let removedStands = false;
  for (const file of holders) {
    const there = addedByPullRequest.get(file);
    if (there !== undefined && lines.removed.some((line) => there.has(line))) removedStands = true;
  }
  const branch = await entryAt(git, at, remoteHead, path);
  const atPoint = await entryAt(git, at, point, path);
  const untouched = (now !== "" && now === branch) || (now === "" && atPoint === "");
  const decision = decidePlainly({ added: lines.added, foundLines, removedStands, untouched });
  if (added.length >= notableAdded.length) return decision;
  return { ...decision, compared: added.length, lines: notableAdded.length };
}

/** Where a conflicted file comes from: its name before a rename, and the commit that brought in the base's side. */
import type { MergedPair } from "./conflict.js";
import type { GitRunner, GitRunOptions } from "./git.js";
import { splitOutput } from "./git.js";
import type { ConflictedFile } from "./types.js";

/** What is known of one conflicted file besides its text. */
export type ConflictOrigin = Pick<ConflictedFile, "renamedFrom" | "broughtBy">;

/** Limits of the search. Past one of them nothing is named. */
export const ORIGIN_LIMITS = {
  /** Commits on the base branch's own line since the two sides parted. */
  commits: 500,
  /** Conflicted files that are looked for. */
  files: 50,
  /** Time for all commands together. */
  totalMs: 20_000,
} as const;

type Git = Pick<GitRunner, "run" | "text">;
/** The options of the next command, with the time that is left. Throws when none is. */
type Next = () => GitRunOptions;

/** Stands before a commit id in the log. No path in git starts with it. */
const COMMIT = "//";

/**
 * Finds the origins of `files`, by path.
 *
 * Invariant: this only helps to name and to count, so a search that fails,
 * takes too long or is over a limit leaves its part out, and the merge goes
 * on. A cancelled job still ends.
 */
export async function conflictOrigins(
  git: Git,
  options: GitRunOptions,
  { ours, theirs }: MergedPair,
  files: readonly string[],
  now: () => number = () => performance.now(),
): Promise<ReadonlyMap<string, ConflictOrigin>> {
  const end = now() + ORIGIN_LIMITS.totalMs;
  const next: Next = () => {
    const timeoutMs = Math.floor(end - now());
    if (timeoutMs <= 0) throw new Error("the search ran out of time");
    return { ...options, timeoutMs };
  };
  const orNothing = async <T>(search: () => Promise<T>, nothing: T): Promise<T> => {
    try {
      return await search();
    } catch (error) {
      if (options.signal?.aborted === true) throw error;
      return nothing;
    }
  };
  const fork = await orNothing(() => git.text(["merge-base", ours, theirs], next()), "");
  if (fork === "") return new Map();
  const renamesTo = (side: string) =>
    orNothing<ReadonlyMap<string, string>>(() => renames(git, next, fork, side), new Map());
  const [byUs, byThem] = [await renamesTo(ours), await renamesTo(theirs)];

  /** Each file with every name it had on the base branch. */
  const named = files.slice(0, ORIGIN_LIMITS.files).map((file) => {
    const renamedFrom = byUs.get(file) ?? byThem.get(file);
    const before = renamedFrom ?? file;
    const after = [...byThem].filter(([, from]) => from === before).map(([to]) => to);
    return { file, renamedFrom, names: [file, before, ...after] };
  });
  const names = named.flatMap((each) => each.names);
  const newest = await orNothing(() => newestCommits(git, next, `${fork}..${theirs}`, names), []);
  return new Map(
    named.map((each) => {
      const { renamedFrom } = each;
      const by = newest.find(({ paths }) => each.names.some((name) => paths.has(name)));
      const origin: ConflictOrigin = {
        ...(renamedFrom === undefined ? {} : { renamedFrom }),
        ...(by === undefined ? {} : { broughtBy: by.commit }),
      };
      return [each.file, origin];
    }),
  );
}

/** New name to old name, by git's own rename detection. */
async function renames(
  git: Git,
  next: Next,
  from: string,
  to: string,
): Promise<ReadonlyMap<string, string>> {
  const flags = ["--no-ext-diff", "--find-renames", "--diff-filter=R", "--name-status", "-z"];
  const fields = splitOutput((await git.run(["diff", ...flags, from, to], next())).stdout, "nul");
  const found = new Map<string, string>();
  for (let i = 0; i + 2 < fields.length; i += 3) {
    found.set(fields[i + 2] ?? "", fields[i + 1] ?? "");
  }
  return found;
}

interface TouchingCommit {
  readonly commit: string;
  readonly paths: Set<string>;
}

/** The commits of `range` on its first line that touched one of `names`, newest first. */
async function newestCommits(
  git: Git,
  next: Next,
  range: string,
  names: readonly string[],
): Promise<readonly TouchingCommit[]> {
  const over = `--max-count=${String(ORIGIN_LIMITS.commits + 1)}`;
  const count = await git.text(["rev-list", "--count", "--first-parent", over, range], next());
  if (Number(count) > ORIGIN_LIMITS.commits) return [];
  // A merge is compared with its first parent: that is what it brought to the branch.
  const flags = ["--first-parent", "--diff-merges=first-parent", "--no-ext-diff", "--no-renames"];
  const paths = [...new Set(names)].map((name) => `:(top,literal)${name}`);
  const log = ["log", ...flags, "--name-only", "-z", `--format=${COMMIT}%H`, range, "--", ...paths];
  const found: TouchingCommit[] = [];
  for (const field of splitOutput((await git.run(log, next())).stdout, "nul")) {
    // Git puts a line break between a commit and its first path.
    const text = field.replace(/^\n/u, "");
    if (text.startsWith(COMMIT)) {
      found.push({ commit: text.slice(COMMIT.length), paths: new Set() });
    } else if (text !== "") found.at(-1)?.paths.add(text);
  }
  return found;
}

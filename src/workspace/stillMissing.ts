/** Asks whether a change of the base that a merge left out still counts for a head. Host git only. */
import type { GitRunner, GitRunOptions } from "./git.js";
import { compareSides, entryAt, holdsChange, linesAt } from "./lostBase.js";
import type { Sides } from "./lostBase.js";
import { linesAdded, linesThePullRequestAdds, readPlainlyGone, telling } from "./plainlyGone.js";

/**
 * One file whose change is missing, and what of its distinctive added lines
 * was found elsewhere. The path and `missing` are untrusted.
 */
export interface MissingFile {
  readonly path: string;
  /** How many distinctive added lines stand elsewhere. */
  readonly found: number;
  /** How many distinctive added lines the base's change has. */
  readonly distinctive: number;
  /** Those that were not found, as they are in the base, bounded. */
  readonly missing: readonly string[];
  /** Set only when the lookup stopped early: this many of `lines` were compared. */
  readonly compared?: number;
  /** Distinctive added lines before the lookup limit. */
  readonly lines?: number;
}

/** Files with a missing change, each with the evidence of the search. */
export interface StillMissing {
  /** Plainly gone ({@link readPlainlyGone}). */
  readonly lost: readonly MissingFile[];
  /** Not found, but it can have been moved, rewritten or settled by hand. */
  readonly unsure: readonly MissingFile[];
}

/** What a merge left out, and where it is asked about. */
export interface MissingQuestion {
  readonly merge: string;
  readonly head: string;
  /** The tip of the base branch now. */
  readonly baseTip: string;
  /** The files the merge lost, and those it settled by hand in another way than either side. */
  readonly lost: readonly string[];
  readonly settled: readonly string[];
}

/**
 * Those of the files whose change is missing in the head as well and still
 * belongs to the base.
 *
 * `sides` are those of the merge. The same comparison is made with the head
 * as the result, and with the base's tip. A file that was changed again where
 * the base changed it collides there. That alone brings nothing back, so the
 * base's lines have to be in it.
 *
 * Invariants:
 * - A change that the base's tip itself no longer holds, because it was taken
 *   back, replaced or removed with its file, is not missing: the only repair
 *   would be to put outdated code back. Where the tip holds a part of it that
 *   the head has not, that is a guess.
 * - A file that was moved after the merge without the change is named by its
 *   new name, as a guess.
 * - What was settled by hand is never more than a guess. It carries the same
 *   evidence as a file that is plainly gone.
 * - A file the comparison names under a new path is a guess, with the
 *   evidence of that path.
 */
export async function stillMissing(
  git: GitRunner,
  at: GitRunOptions,
  sides: Omit<Sides, "newHead">,
  { merge, head, baseTip, lost, settled }: MissingQuestion,
): Promise<StillMissing> {
  const missesIn = async (newHead: string) => {
    const asked: Sides = { ...sides, newHead };
    const seen = await compareSides(git, at, asked);
    const misses = async (path: string): Promise<boolean> =>
      seen.missing.includes(path) ||
      (seen.settled.includes(path) && !(await holdsChange(git, at, asked, path)));
    return { missing: seen.missing, misses };
  };
  const has = async (commit: string, path: string): Promise<boolean> =>
    (await entryAt(git, at, commit, path)) !== "";

  const inHead = await missesIn(head);
  const inTip =
    sides.merged === baseTip
      ? { missing: [], misses: () => Promise.resolve(false) }
      : await missesIn(baseTip);
  /** Missing files that the merge itself did not have by that name: moved since, or named otherwise by the branch. */
  const renamed = async (missing: readonly string[]): Promise<readonly string[]> => {
    const found: string[] = [];
    for (const path of missing) if (!(await has(merge, path))) found.push(path);
    return found;
  };
  /** How much of the change the tip of the base still holds. */
  const heldByTip = async (path: string): Promise<"all" | "part" | "none"> => {
    if (await inTip.misses(path)) {
      const added = await linesAdded(git, at, sides, path);
      const inBase = new Set(telling((await linesAt(git, at, baseTip, path)) ?? []));
      const now = new Set(telling((await linesAt(git, at, head, path)) ?? []));
      return added.some((line) => inBase.has(line) && !now.has(line)) ? "part" : "none";
    }
    // The branch's own name for the file: the tip misses the change by another name, if it does.
    const own = !(await has(baseTip, path)) && !(await has(sides.point, path));
    return own && (await renamed(inTip.missing)).length > 0 ? "part" : "all";
  };

  const plain = new Map<string, MissingFile>();
  const unsure = new Map<string, MissingFile>();
  let adds: ReadonlyMap<string, ReadonlySet<string>> | undefined;
  const evidenceFor = async (
    path: string,
  ): Promise<{ readonly file: MissingFile; readonly plainly: boolean }> => {
    adds ??= await linesThePullRequestAdds(git, at, baseTip, head);
    const decision = await readPlainlyGone(git, at, { ...sides, newHead: head, merge }, path, adds);
    const looked =
      decision.compared !== undefined &&
      decision.lines !== undefined &&
      decision.compared < decision.lines
        ? { compared: decision.compared, lines: decision.lines }
        : {};
    const file = {
      path,
      found: decision.found,
      distinctive: decision.distinctive,
      missing: decision.missing,
      ...looked,
    };
    return { file, plainly: decision.plainly };
  };
  for (const path of [...lost, ...settled]) {
    if (await inHead.misses(path)) {
      const held = await heldByTip(path);
      if (held === "none") continue;
      const evidence = await evidenceFor(path);
      const plainly = held === "all" && lost.includes(path) && evidence.plainly;
      (plainly ? plain : unsure).set(path, evidence.file);
    } else if (!(await has(head, path)) && (await has(merge, path))) {
      for (const now of await renamed(inHead.missing)) {
        if (!(await inTip.misses(now))) unsure.set(now, (await evidenceFor(now)).file);
      }
    }
  }
  for (const path of plain.keys()) unsure.delete(path);
  const byPath = (files: Iterable<MissingFile>): MissingFile[] =>
    [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { lost: byPath(plain.values()), unsure: byPath(unsure.values()) };
}

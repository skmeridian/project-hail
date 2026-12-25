import type { ChangedFile } from "../../forge/types.js";
import type { GateDecision } from "../gate/evaluate.js";
import type { Readable } from "../types.js";

/**
 * How pull requests of one repository and base branch take turns to merge.
 * `off`: not at all. `overlap`: those that change the same files. `serial`:
 * all of them.
 */
export type ConflictOrder = "off" | "overlap" | "serial";

/** The merge-line settings of one repository. */
export interface MergeLinePolicy {
  readonly order: ConflictOrder;
  /** Longest time one pull request holds others back, counted from when it became ready. */
  readonly maxWaitMs: number;
  /** True for a file whose overlap does not count: a regenerated lockfile, or one the operator listed. */
  readonly ignores: (path: string) => boolean;
}

/** A pull request that became ready earlier. */
export interface LineEntry {
  readonly threadKey: string;
  /** Null: unknown, so it overlaps with everything. */
  readonly paths: readonly string[] | null;
  /** How long ago it became ready, by the store's clock. */
  readonly readyForMs: number;
}

/** A longer list is stored as unknown, so a row stays small. */
const MAX_PATHS = 3_000;

/**
 * The paths a pull request occupies, or null when they are not known: the
 * list could not be read (an adapter also reports a list the forge cut short
 * that way) or is very long. A rename occupies both names. Pure.
 */
export function occupiedPaths(files: Readable<readonly ChangedFile[]>): readonly string[] | null {
  if (!files.ok || files.value.length > MAX_PATHS) return null;
  const paths = files.value.flatMap((file) =>
    file.previousPath === undefined ? [file.path] : [file.path, file.previousPath],
  );
  return [...new Set(paths)];
}

/**
 * The entries `paths` has to let go first, in line order. Pure.
 *
 * Invariant: an entry counts only for `maxWaitMs` after it became ready.
 * Entries are older than the caller, so nobody waits longer than that
 * either, whatever happened to the entry and whatever could not be read.
 */
export function aheadOf(
  paths: readonly string[] | null,
  earlier: readonly LineEntry[],
  policy: MergeLinePolicy,
): readonly LineEntry[] {
  if (policy.order === "off") return [];
  const mine = paths === null ? null : new Set(paths.filter((path) => !policy.ignores(path)));
  return earlier.filter((entry) => {
    if (entry.readyForMs >= policy.maxWaitMs) return false;
    if (policy.order === "serial" || mine === null || entry.paths === null) return true;
    return entry.paths.some((path) => mine.has(path));
  });
}

/** One path that alone holds a pull request behind several others. */
export interface HotPath {
  readonly path: string;
  /** Pull requests ahead that share this path and nothing else. */
  readonly alone: number;
  /** All pull requests ahead that have to go first. */
  readonly ahead: number;
}

/** Fewer pull requests ahead than this say nothing about a repository. */
const HOT_PATH_MIN = 3;

/**
 * The path that is the only reason for most of the pull requests in
 * `ahead`, or null. Pure. Such a path makes unrelated pull requests take
 * turns; an operator may want to ignore it or split the file. Not asked
 * when the caller's own paths are unknown.
 */
export function hotPathOf(
  paths: readonly string[],
  ahead: readonly LineEntry[],
  policy: MergeLinePolicy,
): HotPath | null {
  if (policy.order !== "overlap" || ahead.length < HOT_PATH_MIN) return null;
  const mine = new Set(paths.filter((path) => !policy.ignores(path)));
  const alone = new Map<string, number>();
  for (const entry of ahead) {
    const shared = (entry.paths ?? []).filter((path) => mine.has(path));
    const [only] = shared;
    if (only !== undefined && shared.length === 1) alone.set(only, (alone.get(only) ?? 0) + 1);
  }
  for (const [path, count] of alone) {
    if (count * 2 > ahead.length) return { path, alone: count, ahead: ahead.length };
  }
  return null;
}

/** What a gate decision means for a pull request's place in the line. */
export type LineMove = "turn" | "keep" | "leave";

/**
 * Pure. `turn`: it is about to merge or to be brought up to date, so it
 * joins and may have to wait. `keep`: it is on its way there (a check, a
 * review of the new commit) and keeps the place it has. `leave`: it needs a
 * fix or a person, so it holds nobody back.
 */
export function lineMove(decision: GateDecision): LineMove {
  switch (decision.kind) {
    case "merge":
      return "turn";
    case "wait":
    case "retry":
      return "keep";
    case "route":
      if (decision.routeTo === "run.resolve-conflict" || decision.routeTo === "run.update-branch") {
        return "turn";
      }
      return decision.routeTo === "run.internal-review" ||
        decision.routeTo === "run.external-review"
        ? "keep"
        : "leave";
    case "park":
    case "refuse":
    case "skip":
      return "leave";
  }
}

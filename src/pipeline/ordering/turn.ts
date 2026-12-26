import type { ChangedFile } from "../../forge/types.js";
import type { GateDecision } from "../gate/evaluate.js";
import type { Readable } from "../types.js";

/**
 * How pull requests of one repository and base branch take turns to merge.
 * `off`: not at all. `overlap`: those that change the same files. `serial`:
 * all of them.
 */
export type ConflictOrder = "off" | "overlap" | "serial";

/** The merge-order settings of one repository. */
export interface MergeOrder {
  readonly order: ConflictOrder;
  /** Longest time one pull request holds others back, counted from when it became ready. */
  readonly maxWaitMs: number;
  /** True for a file that does not count as shared. */
  readonly ignores: (path: string) => boolean;
}

/** A longer list is stored as unknown, so a row stays small. */
const MAX_PATHS = 3_000;

/**
 * The paths a pull request changes, or null when they are not known: the
 * list could not be read or is very long. A rename occupies both names. Pure.
 */
export function occupiedPaths(files: Readable<readonly ChangedFile[]>): readonly string[] | null {
  if (!files.ok) return null;
  const paths = files.value.flatMap(({ path, previousPath }) =>
    previousPath === undefined ? [path] : [path, previousPath],
  );
  return paths.length > MAX_PATHS ? null : [...new Set(paths)];
}

/** Whether two pull requests change a file that counts. Unknown paths overlap with everything. Pure. */
export function overlaps(
  mine: readonly string[] | null,
  other: readonly string[] | null,
  ignores: MergeOrder["ignores"],
): boolean {
  if (mine === null || other === null) return true;
  const theirs = new Set(other);
  return mine.some((path) => theirs.has(path) && !ignores(path));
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
      switch (decision.routeTo) {
        case "run.resolve-conflict":
        case "run.update-branch":
          return "turn";
        case "run.internal-review":
        case "run.external-review":
          return "keep";
        default:
          return "leave";
      }
    case "park":
    case "refuse":
    case "skip":
      return "leave";
  }
}

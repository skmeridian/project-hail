import { matchesAnyPath } from "./pathGlob.js";
import type { ChangeMeasure, DiffStatFile, MeasuredFile } from "./sizeTypes.js";

function lines(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function total(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : null;
}

const byPath = (a: { readonly path: string }, b: { readonly path: string }): number =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

/**
 * Measures a diff for the size limits: changed lines, files and the largest
 * file, with generated, lock and vendored paths left out.
 *
 * Invariant: a file whose path matches `excludedPaths` adds nothing to any
 * counted figure, so regenerating a lockfile can never trip a line limit.
 * What was left out is reported beside the counted figures, not hidden. A
 * binary file counts as a file with no lines. The result does not depend on
 * the order of `files`.
 */
export function measureChange(
  files: readonly DiffStatFile[],
  excludedPaths: readonly string[],
): ChangeMeasure {
  const counted: MeasuredFile[] = [];
  let excludedLines = 0;
  let excludedFiles = 0;
  for (const file of files) {
    const changedLines = lines(file.addedLines) + lines(file.deletedLines);
    if (matchesAnyPath(excludedPaths, file.path)) {
      excludedLines += changedLines;
      excludedFiles += 1;
      continue;
    }
    counted.push({
      path: file.path,
      changedLines,
      linesBefore: total(file.linesBefore),
      linesAfter: total(file.linesAfter),
    });
  }
  counted.sort(byPath);
  let largest: MeasuredFile | null = null;
  for (const file of counted) {
    if (largest === null || file.changedLines > largest.changedLines) largest = file;
  }
  return {
    changedLines: counted.reduce((sum, file) => sum + file.changedLines, 0),
    files: counted.length,
    excludedLines,
    excludedFiles,
    largestFile:
      largest === null ? null : { path: largest.path, changedLines: largest.changedLines },
    counted,
  };
}

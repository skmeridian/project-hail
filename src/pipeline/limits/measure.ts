import { matchesAnyPath } from "./pathGlob.js";
import type { ChangeMeasure, DiffStatFile, MeasuredFile, SizeExclusions } from "./sizeTypes.js";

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

const normalise = (path: string): string => path.replaceAll("\\", "/").replace(/^(?:\.\/)+/u, "");

/**
 * Measures a diff for the size limits: changed lines, files and the largest
 * file, with lockfiles and generated files left out.
 *
 * `baseGeneratedPaths` are the changed paths that the BASE branch marks
 * generated (its `.gitattributes`, attribute `linguist-generated`), read by
 * the host and passed in as data. Compared exactly. Attributes from the pull
 * request's own head must never be passed: the author writes those.
 *
 * Invariants: a file is excluded only by an exact lockfile name, an
 * operator-configured pattern or the base branch's own marking, so an author
 * cannot hide size by choosing a file name or directory. An excluded file
 * adds nothing to any counted figure (regenerating a lockfile never trips a
 * line limit), and what was left out is reported, not hidden. A binary file
 * counts as a file with no lines. The result does not depend on the order
 * of `files`.
 */
export function measureChange(
  files: readonly DiffStatFile[],
  exclusions: SizeExclusions,
  baseGeneratedPaths: readonly string[],
): ChangeMeasure {
  const lockfiles = new Set(exclusions.lockfiles);
  const generated = new Set(baseGeneratedPaths.map(normalise));
  const excluded = (path: string): boolean => {
    const clean = normalise(path);
    return (
      lockfiles.has(clean.slice(clean.lastIndexOf("/") + 1)) ||
      generated.has(clean) ||
      matchesAnyPath(exclusions.excludedPaths, clean)
    );
  };
  const counted: MeasuredFile[] = [];
  let excludedLines = 0;
  let excludedFiles = 0;
  for (const file of files) {
    const changedLines = lines(file.addedLines) + lines(file.deletedLines);
    if (excluded(file.path)) {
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

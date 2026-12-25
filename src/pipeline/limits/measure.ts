import { matchesAnyPath } from "./pathGlob.js";
import type {
  ChangeMeasure,
  DiffStatFile,
  MeasuredFile,
  SizeExclusions,
  SizeTreeFacts,
} from "./sizeTypes.js";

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
 * Invariants: a file is excluded only when it is a known lockfile with one
 * of its manifests in the same directory of both the base and the head
 * tree, when an operator-configured
 * pattern matches it, or when the base branch itself marks it generated. An
 * author cannot hide size by choosing a file name or directory. An excluded
 * file adds nothing to any counted figure (regenerating a lockfile never
 * trips a line limit), and what was left out is reported, not hidden. A
 * binary file counts as a file with no lines. The result does not depend on
 * the order of `files`.
 */
export function measureChange(
  files: readonly DiffStatFile[],
  exclusions: SizeExclusions,
  tree: SizeTreeFacts,
): ChangeMeasure {
  const manifestsOf = new Map(exclusions.lockfiles.map((r) => [r.lockfile, r.manifests]));
  const inBase = new Set(tree.baseManifestPaths.map(normalise));
  const manifests = new Set(tree.manifestPaths.map(normalise).filter((path) => inBase.has(path)));
  const generated = new Set(tree.baseGeneratedPaths.map(normalise));
  const excluded = (path: string): boolean => {
    const clean = normalise(path);
    const slash = clean.lastIndexOf("/");
    const beside = manifestsOf.get(clean.slice(slash + 1)) ?? [];
    return (
      beside.some((manifest) => manifests.has(clean.slice(0, slash + 1) + manifest)) ||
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

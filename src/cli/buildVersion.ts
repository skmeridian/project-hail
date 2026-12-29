/**
 * The version a build reports: the package version and the commit it was
 * built from. Pure. The built program reads a file the build wrote; it does
 * not call git. A run from source may.
 */
import path from "node:path";
import { isFullCommitId, FULL_COMMIT_ID } from "../util/commitId.js";

/** A package version this repository ships, or a pre-release of that shape. */
const PACKAGE = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;

/** One formatted version shared by display, worker comparison and reports. */
export const FORMATTED_VERSION = new RegExp(
  `^[0-9]+\\.[0-9]+\\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\\+[0-9A-Za-z.-]+)? \\((?:${FULL_COMMIT_ID}|unknown)(?:\\+changed)?\\)$`,
  "u",
);

/**
 * A version string Hail itself stored or a program reported. A line that
 * does not match is not repeated: it could be anything a process printed.
 */
const PLAIN = new RegExp(
  `^(?:${FORMATTED_VERSION.source.slice(1, -1)}|unknown|[0-9A-Za-z][0-9A-Za-z._+-]{0,40})$`,
  "u",
);

/** The commit text, or `unknown` when it is not forty hex digits. */
export function commitText(raw: string): string {
  const text = raw.trim().toLowerCase();
  const changed = text.endsWith("+changed");
  const id = changed ? text.slice(0, -8) : text;
  return isFullCommitId(id) ? `${id}${changed ? "+changed" : ""}` : "unknown";
}

/** `0.0.0 (commit)` or `0.0.0 (unknown)`. A package version of another shape becomes `unknown`. */
export function formatVersion(pkg: string, commit: string): string {
  const version = PACKAGE.test(pkg) ? pkg : "unknown";
  return `${version} (${commitText(commit)})`;
}

/** True when this file is the source tree's command line, not the built one. */
export function sourceModule(file: string): boolean {
  return file.includes(`${path.sep}src${path.sep}cli${path.sep}`);
}

/**
 * The version to report. Exactly one of the two readers runs: the source
 * tree reads the commit it is given, and a build reads the file the build wrote.
 */
export function versionOf(options: {
  readonly moduleFile: string;
  readonly pkg: string;
  readonly readBuilt: () => string;
  readonly readSource: () => string;
}): string {
  const read = sourceModule(options.moduleFile) ? options.readSource : options.readBuilt;
  let commit: string;
  try {
    commit = commitText(read());
  } catch {
    commit = "unknown";
  }
  return formatVersion(options.pkg, commit);
}

/** A stored or reported version safe to print, or `?`. */
export function plainVersion(text: string): string {
  const one = text.replace(/\s+/gu, " ").trim();
  return PLAIN.test(one) ? one : "?";
}

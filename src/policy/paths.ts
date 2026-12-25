import type { ChangedFile } from "../forge/types.js";

const MAX_GLOB_LENGTH = 256;

/**
 * Compiles a glob to an anchored regular expression. `**` crosses directory
 * separators, `*` and `?` do not. Built without nested quantifiers, so a
 * hostile path cannot make matching slow. Throws on an empty or oversized glob.
 */
export function globToRegExp(glob: string): RegExp {
  if (glob.length === 0 || glob.length > MAX_GLOB_LENGTH) {
    throw new RangeError(`glob must be 1 to ${String(MAX_GLOB_LENGTH)} characters`);
  }
  let source = "";
  let index = 0;
  while (index < glob.length) {
    const char = glob.charAt(index);
    if (char === "*" && glob.charAt(index + 1) === "*") {
      // `**/` also matches zero directories, so `**/a.md` matches `a.md`.
      if (glob.charAt(index + 2) === "/") {
        source += "(?:[^/]+/)*";
        index += 3;
      } else {
        source += ".*";
        index += 2;
      }
      continue;
    }
    if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    index += 1;
  }
  return new RegExp(`^${source}$`, "s");
}

/**
 * True when `path` matches at least one glob. Paths are compared exactly as
 * the code host reports them (`/`-separated, case-sensitive); no
 * normalisation, so `..` segments or a different case never match by accident.
 */
export function matchesAny(path: string, globs: readonly string[]): boolean {
  return globs.some((glob) => globToRegExp(glob).test(path));
}

/** Every path a change touches. A rename touches both its old and its new path, so a rule cannot be dodged by moving a file. */
export function changedPaths(files: readonly ChangedFile[]): string[] {
  const paths = new Set<string>();
  for (const file of files) {
    paths.add(file.path);
    if (file.previousPath !== undefined) paths.add(file.previousPath);
  }
  return [...paths];
}

/** True when at least one path changed and every changed path matches a glob. An empty change never qualifies. */
export function allPathsMatch(files: readonly ChangedFile[], globs: readonly string[]): boolean {
  const paths = changedPaths(files);
  return paths.length > 0 && paths.every((path) => matchesAny(path, globs));
}

/** True when some changed path matches a glob. */
export function anyPathMatches(files: readonly ChangedFile[], globs: readonly string[]): boolean {
  return changedPaths(files).some((path) => matchesAny(path, globs));
}

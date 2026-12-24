/**
 * Path patterns for policy rules. Supported syntax, on `/`-separated
 * repository paths: `*` (within one segment), `**` (any number of segments),
 * `?` (one character within a segment). Everything else is literal. A
 * pattern without a `/` matches the file name in any directory, so
 * `*.lock` means "every lock file". Matching is case-insensitive, because a
 * rule that protects a path must also hold on a case-insensitive checkout.
 */
export function globToRegExp(pattern: string): RegExp {
  const anchored = pattern.includes("/") ? pattern.replace(/^\//u, "") : `**/${pattern}`;
  let source = "";
  for (let i = 0; i < anchored.length; i += 1) {
    const char = anchored.charAt(i);
    if (char === "*") {
      if (anchored.charAt(i + 1) === "*") {
        i += 1;
        if (anchored.charAt(i + 1) === "/") {
          i += 1;
          source += "(?:[^/]+/)*";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "iu");
}

/** Builds a predicate that is true when a path matches any of the patterns. */
export function pathMatcher(patterns: readonly string[]): (path: string) => boolean {
  const compiled = patterns.map(globToRegExp);
  return (path) => compiled.some((re) => re.test(path));
}

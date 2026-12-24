/**
 * Name patterns for check names and branch names: a literal, or a glob where
 * `*` matches any run of characters and `?` exactly one. Nothing else is
 * special, so an untrusted name can never be read as a pattern language.
 */

/** True when the pattern contains a wildcard. */
export function isGlob(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

/**
 * Whether `name` matches `pattern` in full. Matching is case-sensitive and
 * runs in time linear in the product of the two lengths (no backtracking
 * regular expression is built from configuration).
 */
export function matchesGlob(pattern: string, name: string): boolean {
  const p = Array.from(pattern);
  const n = Array.from(name);
  let pi = 0;
  let ni = 0;
  let starAt = -1;
  let resumeAt = 0;
  while (ni < n.length) {
    const pc = p[pi];
    if (pc !== undefined && pc !== "*" && (pc === "?" || pc === n[ni])) {
      pi += 1;
      ni += 1;
    } else if (pc === "*") {
      starAt = pi;
      resumeAt = ni;
      pi += 1;
    } else if (starAt >= 0) {
      pi = starAt + 1;
      resumeAt += 1;
      ni = resumeAt;
    } else {
      return false;
    }
  }
  while (p[pi] === "*") pi += 1;
  return pi === p.length;
}

/** Whether `name` matches at least one of the patterns. An empty list matches nothing. */
export function matchesAny(patterns: readonly string[], name: string): boolean {
  return patterns.some((pattern) => matchesGlob(pattern, name));
}

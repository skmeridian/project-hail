/**
 * Path patterns for the size limits, on `/`-separated repository paths:
 * `*` matches within one segment, `**` any number of whole segments, `?` one
 * character within a segment; everything else is literal. A pattern without
 * a `/` names a file in any directory, so `*.lock` means every lock file.
 * Matching ignores case, because the same file must be excluded on a
 * case-insensitive checkout too.
 *
 * Invariant: no regular expression is built from configuration, and matching
 * one segment is linear in the product of the two lengths.
 */

function matchesSegment(pattern: string, name: string): boolean {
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

function matchesSegments(pattern: readonly string[], path: readonly string[]): boolean {
  /** reachable[i]: the pattern consumed so far can end exactly before path segment i. */
  let reachable = new Array<boolean>(path.length + 1).fill(false);
  reachable[0] = true;
  for (const part of pattern) {
    const next = new Array<boolean>(path.length + 1).fill(false);
    if (part === "**") {
      let seen = false;
      for (let i = 0; i <= path.length; i += 1) {
        seen ||= reachable[i] === true;
        next[i] = seen;
      }
    } else {
      for (let i = 0; i < path.length; i += 1) {
        if (reachable[i] === true && matchesSegment(part, path[i] ?? "")) next[i + 1] = true;
      }
    }
    reachable = next;
  }
  return reachable[path.length] === true;
}

function segments(text: string): string[] {
  return text
    .replaceAll("\\", "/")
    .toLowerCase()
    .split("/")
    .filter((part) => part !== "" && part !== ".");
}

/** Whether the repository path matches the pattern in full. */
export function matchesPath(pattern: string, path: string): boolean {
  const parts = segments(pattern);
  if (parts.length === 0) return false;
  const anchored = pattern.includes("/") ? parts : ["**", ...parts];
  return matchesSegments(anchored, segments(path));
}

/** Whether the path matches at least one pattern. An empty list matches nothing. */
export function matchesAnyPath(patterns: readonly string[], path: string): boolean {
  return patterns.some((pattern) => matchesPath(pattern, path));
}

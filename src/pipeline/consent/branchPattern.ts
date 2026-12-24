/**
 * Branch patterns for `branch` consent. A small glob, matched against the
 * whole branch name, case-sensitive:
 *
 * - `*` matches any run of characters except `/`;
 * - `**` matches any run of characters including `/`;
 * - `?` matches one character except `/`;
 * - everything else matches itself.
 */

const MAX_PATTERN_LENGTH = 200;
const MAX_BRANCH_LENGTH = 255;
const MAX_WILDCARDS = 8;

/**
 * Compiles a branch pattern to a matcher, or returns null when the pattern
 * is unusable (empty, contains whitespace, too long, or has more than eight
 * wildcards). A null matcher means "never matches": a bad pattern can only
 * withhold consent. The wildcard and length caps bound the matching work, so
 * an untrusted branch name cannot make it slow.
 */
export function compileBranchPattern(pattern: string): ((branch: string) => boolean) | null {
  if (pattern === "" || pattern.length > MAX_PATTERN_LENGTH || /\s/u.test(pattern)) return null;
  let source = "";
  let wildcards = 0;
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern.charAt(i);
    if (char === "*") {
      wildcards += 1;
      if (pattern.charAt(i + 1) === "*") {
        while (pattern.charAt(i + 1) === "*") i += 1;
        source += ".*";
      } else {
        source += "[^/]*";
      }
    } else if (char === "?") {
      wildcards += 1;
      source += "[^/]";
    } else {
      source += char.replace(/[\\^$.|+()[\]{}-]/gu, "\\$&");
    }
  }
  if (wildcards > MAX_WILDCARDS) return null;
  const re = new RegExp(`^${source}$`, "su");
  return (branch) => branch.length <= MAX_BRANCH_LENGTH && re.test(branch);
}

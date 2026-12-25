/**
 * Path matching for security rules. Patterns are a small glob dialect:
 * `**` matches any run of characters including `/`, `*` any run without `/`,
 * `?` one character other than `/`. A pattern without `/` is matched against
 * the file name alone, so `*.pem` matches at any depth.
 */

/** Normalises a path to forward slashes without a leading `./` or `/`, so rules behave the same on Windows. */
export function normalisePath(path: string): string {
  return path.replace(/\\/gu, "/").replace(/^(?:\.\/|\/)+/u, "");
}

/** The last segment of a normalised path. */
export function baseName(path: string): string {
  const normalised = normalisePath(path);
  return normalised.slice(normalised.lastIndexOf("/") + 1);
}

function toRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern.charAt(i);
    if (ch === "*") {
      if (pattern.charAt(i + 1) === "*") {
        i += 1;
        // `**/` also matches zero directories.
        if (pattern.charAt(i + 1) === "/") {
          i += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (ch === "?") {
      source += "[^/]";
    } else {
      source += ch.replace(/[.+^${}()|[\]\\]/u, "\\$&");
    }
  }
  return new RegExp(`^${source}$`, "u");
}

/**
 * True when `path` matches `pattern`. Matching is case-sensitive and total:
 * a pattern never matches a path it does not fully describe, so an allow-list
 * entry cannot cover more files than it names.
 */
export function matchesPath(pattern: string, path: string): boolean {
  const normalised = normalisePath(path);
  const glob = normalisePath(pattern);
  if (glob === "") return false;
  const subject = glob.includes("/") ? normalised : baseName(normalised);
  return toRegExp(glob).test(subject);
}

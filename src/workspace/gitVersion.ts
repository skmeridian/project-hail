/** What Hail's own git work needs from the installed git, by the version that brought it. All pure. */
const SHA256 = [2, 29] as const;
const MERGE_TREE = [2, 38] as const;

const text = ([major, minor]: readonly [number, number]): string =>
  `${String(major)}.${String(minor)}`;

/** The oldest git that can make a SHA-256 repository. */
export const MIN_SHA256_GIT = text(SHA256);
/** The oldest git that does everything the host does with one: it has `git merge-tree --write-tree`. */
export const MIN_HOST_GIT = text(MERGE_TREE);

/**
 * The version in the output of `git --version` when it is older than that,
 * otherwise null. An output that names no version is null too: a git that
 * calls itself something else is not refused for that.
 */
function olderThan(output: string, [major, minor]: readonly [number, number]): string | null {
  const [, first, second] = /^git version (\d{1,4})\.(\d{1,4})/u.exec(output) ?? [];
  if (first === undefined || second === undefined) return null;
  const old = Number(first) < major || (Number(first) === major && Number(second) < minor);
  return old ? `${first}.${second}` : null;
}

/** The version in the output of `git --version` when it cannot handle SHA-256, otherwise null. */
export function tooOldForSha256(output: string): string | null {
  return olderThan(output, SHA256);
}

/** What to tell the operator of a worker about an old git, or null when it is new enough. */
export function oldGitWarning(output: string): string | null {
  const version = olderThan(output, MERGE_TREE);
  if (version === null) return null;
  const sha256 =
    tooOldForSha256(output) === null
      ? ""
      : `, and below ${MIN_SHA256_GIT} no repository with SHA-256 commit ids can be checked out`;
  return `git ${version} is too old: install ${MIN_HOST_GIT} or later. Merging the base branch and checking a change before a push fail with it${sha256}`;
}

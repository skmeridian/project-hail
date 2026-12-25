/** What Hail's own git work needs from the installed git. All pure. */
const VERSION = /^git version (\d{1,4})\.(\d{1,4})/u;
const MAJOR = 2;
const MINOR = 38;

/**
 * The oldest git a worker can make checkouts with. It brought
 * `git merge-tree --write-tree`, which merges the base branch and measures
 * what a push adds. SHA-256 repositories need less (2.29).
 */
export const MIN_HOST_GIT = `${String(MAJOR)}.${String(MINOR)}`;

/** Whether the output of `git --version` names a version at all. */
export function namesGitVersion(output: string): boolean {
  return VERSION.test(output);
}

/** What to tell the operator of a worker about an old git, or null when it is not known to be old. */
export function oldGitProblem(output: string): string | null {
  const [, major, minor] = VERSION.exec(output) ?? [];
  if (major === undefined || minor === undefined) return null;
  const old = Number(major) < MAJOR || (Number(major) === MAJOR && Number(minor) < MINOR);
  if (!old) return null;
  return `git ${major}.${minor} is too old: install ${MIN_HOST_GIT} or later. Merging the base branch and checking a change before a push fail with it`;
}

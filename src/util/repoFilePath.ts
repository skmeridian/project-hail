/**
 * Whether `path` names one file inside a repository, written as code hosts
 * write it: from the root, with `/`, without a step upwards. Pure.
 *
 * Invariant: an accepted path stays inside the repository wherever it is put,
 * in a URL as well as below a directory, and it cannot end a line or a code
 * span of a text that names it.
 */
export function isRepoFilePath(path: string): boolean {
  if (path.length > 300 || /[\\`\p{C}\p{Zl}\p{Zp}]/u.test(path)) return false;
  return path.split("/").every((part) => part.trim() !== "" && part !== "." && part !== "..");
}

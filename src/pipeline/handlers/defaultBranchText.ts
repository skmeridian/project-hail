/**
 * The sentence for a push that was refused because of the default branch, or
 * an empty text. It begins with a space, to follow another sentence.
 */
export function defaultBranchText(rules: readonly string[]): string {
  if (rules.includes("default-branch")) {
    return " The branch of this pull request is the default branch of the repository now, and Hail never pushes to that branch.";
  }
  if (rules.includes("default-branch-unknown")) {
    return " The code host did not say which branch is the default one. Hail never pushes to that branch, so it pushed nothing.";
  }
  return "";
}

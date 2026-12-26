import type { PullCommit } from "../../forge/types.js";
import type { RuleCommit } from "../../policy/index.js";

/**
 * The commits of a pull request as the optional rules judge them, with the
 * ones Hail pushed itself marked `own`.
 *
 * Invariant: `startOf` answers from Hail's record of its own pushes, with the
 * commit a pushed head was built on. Marked are that head and the commits
 * under it, first parents only, down to that start. When the start is not
 * reached, the head alone is. An author in a commit is free text and counts
 * for nothing.
 *
 * @param commits every commit of the pull request, as the code host lists them
 * @throws what `startOf` throws: a record that cannot be read marks nothing
 */
export async function ruleCommits(
  commits: readonly PullCommit[],
  startOf: (head: string) => Promise<string | null>,
): Promise<readonly RuleCommit[]> {
  const byId = new Map(commits.map((commit) => [commit.sha, commit]));
  const own = new Set<string>();
  for (const { sha } of commits) {
    const start = await startOf(sha);
    if (start === null) continue;
    const pushed = new Set<string>();
    let at = byId.get(sha);
    while (at !== undefined && at.sha !== start && !pushed.has(at.sha)) {
      pushed.add(at.sha);
      at = byId.get(at.parents[0] ?? "");
    }
    for (const one of at?.sha === start ? pushed : [sha]) own.add(one);
  }
  return commits.map(({ sha, message, parents, emails }) => ({
    ...{ sha, message, parents: parents.length, emails },
    own: own.has(sha),
  }));
}

import type { Job } from "../../core/types.js";
import { prRefFromThreadKey, repoRefFromKey } from "../../forge/types.js";
import type { RepoRef } from "../../forge/types.js";
import { parseIssueThreadKey } from "../../util/threadKey.js";

/**
 * The repository a job is about, or null when it names none. The key of a pull
 * request names it, and so does the key of a job about a whole repository. The
 * key of an issue holds only the repository's id, so its name is in the
 * payload; the queue takes no job of an issue without it.
 */
export function repoOfJob(
  { threadKey, payload }: Pick<Job, "threadKey" | "payload">,
  defaultForgeId: string,
): RepoRef | null {
  const issue = parseIssueThreadKey(threadKey);
  if (issue === null) {
    return (
      prRefFromThreadKey(threadKey, defaultForgeId)?.repo ??
      repoRefFromKey(threadKey, defaultForgeId)
    );
  }
  const { repoKey } = payload;
  const repo = typeof repoKey === "string" ? repoRefFromKey(repoKey, defaultForgeId) : null;
  // The id in the key and the name in the payload are of one code host, or neither is believed.
  return repo?.forgeId === issue.forgeId ? repo : null;
}

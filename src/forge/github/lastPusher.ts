import type { Actor, PullRequest } from "../types.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, isRecord, optString } from "./json.js";
import { restActor } from "./map.js";

const WHAT = "GitHub response";

/** The activities that put a commit at the tip of a branch. */
const PUSHES: ReadonlySet<string> = new Set(["branch_creation", "push", "force_push"]);

/**
 * Builds the read of who pushed the current head of a pull request, from
 * "List repository activities" (Contents, read), newest first.
 *
 * Invariant: an account is named only when an activity says that it made the
 * branch point at exactly this head. Null means that nobody is named: the
 * head is in a fork, whose activities belong to the other repository, the
 * push is not listed (yet), or the account is gone. The author or committer
 * of the commit is no substitute, because both are free text in Git.
 */
export function createLastPusher(api: GitHubApi): (pull: PullRequest) => Promise<Actor | null> {
  return async (pull) => {
    if (pull.headIsFork) return null;
    const { repo } = pull.ref;
    const ref = `refs/heads/${pull.headBranch}`;
    const entries = await api.paginate(
      { method: "GET", path: `${repoPath(repo)}/activity`, repo, query: { ref } },
      undefined,
      // The push of the current head is among the newest entries, or it is not listed.
      () => true,
    );
    const push = entries.find(
      (entry) =>
        optString(entry, "after", WHAT) === pull.headSha &&
        PUSHES.has(optString(entry, "activity_type", WHAT) ?? ""),
    );
    const actor = at(push, "actor");
    if (!isRecord(actor)) return null;
    const account = restActor(actor);
    return account.id === undefined ? null : account;
  };
}

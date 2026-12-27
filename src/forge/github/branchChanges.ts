import type { BranchChange, BranchChangeKind, BranchHistory, PullRequest } from "../types.js";
import { repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, isRecord, reqSha, reqString, withoutUndefined } from "./json.js";
import { restActor } from "./map.js";

const WHAT = "GitHub response";

/** Pages of 100. More than this, with a further page still linked, is a cut-off list. */
const MAX_PAGES = 10;

/**
 * Builds the read of who changed a pull request's branch, from "List
 * repository activities" (Contents, read is enough; without it GitHub answers
 * 403, which the transport raises as `forbidden`).
 *
 * Newest first. Pages follow the `Link` header and its `after` cursor, not
 * page numbers. Reading stops at the newest `branch_creation`, because that
 * is where the current branch starts; a renamed branch is a new list whose
 * single creation sits at the head, and earlier pushes are not in it. At
 * most ten pages are read. A further page is `cutOff`, not a thrown error
 * and not an empty answer.
 *
 * A new entry can show up about half a second after the push. This read does
 * not wait: a list that has not reached the head yet is what it is, and the
 * caller asks again.
 *
 * `before` or `after` may be all zeros when the branch was created or
 * deleted. An unknown `activity_type` is `other`. A null `actor` names nobody.
 */
export function createBranchChanges(api: GitHubApi): (pull: PullRequest) => Promise<BranchHistory> {
  return async (pull) => {
    const { repo } = pull.ref;
    const ref = `refs/heads/${pull.headBranch}`;
    const { items, cutOff } = await api.readCapped(
      { method: "GET", path: `${repoPath(repo)}/activity`, repo, query: { ref } },
      MAX_PAGES,
      (page) =>
        page.some((entry) => isRecord(entry) && entry["activity_type"] === "branch_creation"),
    );
    return { changes: items.map(mapChange), cutOff };
  };
}

function mapChange(entry: unknown): BranchChange {
  const actor = at(entry, "actor");
  const actorId = isRecord(actor) ? restActor(actor).id : undefined;
  return withoutUndefined({
    kind: kindOf(reqString(entry, "activity_type", WHAT)),
    actorId,
    before: reqSha(entry, "before", WHAT),
    after: reqSha(entry, "after", WHAT),
    at: reqString(entry, "timestamp", WHAT),
  });
}

function kindOf(activity: string): BranchChangeKind {
  switch (activity) {
    case "push":
      return "pushed";
    case "force_push":
      return "force-pushed";
    case "branch_creation":
      return "created";
    case "branch_deletion":
      return "deleted";
    case "pr_merge":
    case "merge_queue_merge":
      return "merge";
    default:
      return "other";
  }
}

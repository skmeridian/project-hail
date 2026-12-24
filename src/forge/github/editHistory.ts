import { HostError } from "../types.js";
import type { Actor, EditHistory, Target } from "../types.js";
import { ownerAndName } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, isRecord, optString, reqArray, reqString } from "./json.js";
import { graphqlActor } from "./map.js";

const WHAT = "GitHub response";

const SUBJECT = `author { __typename login } editor { __typename login } lastEditedAt`;

const EDITORS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      ... on Issue {
        ${SUBJECT}
        timelineItems(last: 1, itemTypes: [RENAMED_TITLE_EVENT]) {
          nodes { ... on RenamedTitleEvent { actor { __typename login } } }
        }
      }
      ... on PullRequest {
        ${SUBJECT}
        timelineItems(last: 1, itemTypes: [RENAMED_TITLE_EVENT]) {
          nodes { ... on RenamedTitleEvent { actor { __typename login } } }
        }
      }
    }
  }
}`;

const LABELED_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      ... on Issue {
        timelineItems(first: 100, after: $after, itemTypes: [LABELED_EVENT]) {
          pageInfo { hasNextPage endCursor }
          nodes { ... on LabeledEvent { createdAt label { name } } }
        }
      }
      ... on PullRequest {
        timelineItems(first: 100, after: $after, itemTypes: [LABELED_EVENT]) {
          pageInfo { hasNextPage endCursor }
          nodes { ... on LabeledEvent { createdAt label { name } } }
        }
      }
    }
  }
}`;

function subject(data: unknown): Record<string, unknown> {
  const node = at(data, "repository.issueOrPullRequest");
  if (!isRecord(node)) throw new HostError("not_found", "GitHub has no such issue or pull request");
  return node;
}

/**
 * Builds the edit-history service.
 *
 * A body counts as instruction only if its last editor is trusted, so the
 * answers lean towards "unknown":
 *
 * - `body` is the author when the body was never edited, the editor when it
 *   was, and null when the editor's account is gone;
 * - `title` is the account behind the last rename, or the author when the
 *   title was never renamed;
 * - `labelAddedAt` is the latest time the label was added, or null when the
 *   timeline has no such event.
 */
export function createEditHistory(api: GitHubApi): EditHistory {
  return {
    async lastEditors(target: Target): Promise<{ body: Actor | null; title: Actor | null }> {
      const node = subject(
        await api.graphql(
          EDITORS_QUERY,
          { ...ownerAndName(target.repo), number: target.number },
          { repo: target.repo },
        ),
      );
      const author = graphqlActor(node["author"]);
      const edited = optString(node, "lastEditedAt", WHAT) !== undefined;
      const renames = reqArray(node, "timelineItems.nodes", WHAT);
      const lastRename = renames.at(-1);
      return {
        body: edited ? graphqlActor(node["editor"]) : author,
        title: lastRename === undefined ? author : graphqlActor(at(lastRename, "actor")),
      };
    },

    async labelAddedAt(target: Target, label: string): Promise<string | null> {
      const events = await api.graphqlAll(
        LABELED_QUERY,
        { ...ownerAndName(target.repo), number: target.number },
        (data) => subject(data)["timelineItems"],
        { repo: target.repo },
      );
      let latest: string | null = null;
      for (const event of events) {
        // Label names are unique without regard to case.
        if (optString(event, "label.name", WHAT)?.toLowerCase() !== label.toLowerCase()) continue;
        const at_ = reqString(event, "createdAt", WHAT);
        if (latest === null || Date.parse(at_) > Date.parse(latest)) latest = at_;
      }
      return latest;
    },
  };
}

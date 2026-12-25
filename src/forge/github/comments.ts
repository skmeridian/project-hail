import { HostError, isHostError } from "../types.js";
import type { Comment, ForgeIdentity, RepoRef, Target } from "../types.js";
import { ownerAndName, repoPath } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, isRecord, optString } from "./json.js";
import { issuePath } from "./labels.js";
import { COMMENT_FIELDS, mapGraphqlComment, mapRestComment } from "./map.js";
import type { WritePacer } from "./pacing.js";

/** The comment read operations. Every comment carries its edit state, its last editor and its visibility. */
export interface CommentReads {
  list(target: Target, options?: { since?: string }): Promise<Comment[]>;
  get(repo: RepoRef, commentId: string, target?: Target): Promise<Comment | null>;
}

// One query for issues and pull requests: on GitHub both share a number space
// and the same comment type.
const LIST_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $number) {
      __typename
      ... on Issue { comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${COMMENT_FIELDS} } } }
      ... on PullRequest { comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${COMMENT_FIELDS} } } }
    }
  }
}`;

const NODE_QUERY = `query($id: ID!) {
  node(id: $id) { ... on IssueComment { ${COMMENT_FIELDS} } }
}`;

/**
 * Builds the comment reads.
 *
 * Comments are read through GraphQL because only it reports whether a
 * comment was edited, by whom, and whether it is minimized; a command in a
 * comment is trusted only when both its author and its last editor are, and
 * an edit by an account GitHub can no longer name makes it no command at all.
 *
 * - `list` returns every comment, oldest first, or throws `truncated`.
 * - `get` returns null only when GitHub says the comment does not exist.
 */
export function createCommentReads(api: GitHubApi): CommentReads {
  return {
    async list(target: Target, options: { since?: string } = {}): Promise<Comment[]> {
      const since = options.since === undefined ? undefined : Date.parse(options.since);
      if (since !== undefined && Number.isNaN(since)) {
        throw new HostError("validation", "since is not a timestamp");
      }
      const nodes = await api.graphqlAll(
        LIST_QUERY,
        { ...ownerAndName(target.repo), number: target.number },
        (data) => {
          const subject = at(data, "repository.issueOrPullRequest");
          if (!isRecord(subject))
            throw new HostError("not_found", "GitHub has no such issue or pull request");
          return subject["comments"];
        },
        { repo: target.repo },
      );
      const comments = nodes.map(mapGraphqlComment);
      if (since === undefined) return comments;
      // Same meaning as the REST `since` parameter: last updated at or after the time.
      return comments.filter(
        (comment) => Date.parse(comment.updatedAt ?? comment.createdAt) >= since,
      );
    },

    async get(repo: RepoRef, commentId: string): Promise<Comment | null> {
      if (!/^[0-9]+$/u.test(commentId)) {
        throw new HostError("validation", "a GitHub comment id is a decimal number");
      }
      let json: unknown;
      try {
        json = await api.json({
          method: "GET",
          path: `${repoPath(repo)}/issues/comments/${commentId}`,
          repo,
        });
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
      // The REST answer names the node; GraphQL adds the editor and the minimized flag.
      const nodeId = optString(json, "node_id", "GitHub response");
      if (nodeId === undefined) return mapRestComment(json);
      const data = await api.graphql(NODE_QUERY, { id: nodeId }, { repo });
      const node = data["node"];
      // Deleted between the two reads.
      if (!isRecord(node) || node["body"] === undefined) return null;
      return mapGraphqlComment(node);
    },
  };
}

/** The comment write operations. */
export interface CommentWrites {
  post(target: Target, body: string, options?: { as?: ForgeIdentity }): Promise<Comment>;
}

/**
 * Builds the comment writes. `post` sends the body exactly as given: the
 * caller has already passed it through the outbound guard. Posting is not
 * idempotent on GitHub, so the caller keys it in its effect table and, after
 * an unknown outcome, looks for the comment before posting again.
 */
export function createCommentWrites(api: GitHubApi, pacer: WritePacer): CommentWrites {
  return {
    async post(target, body, options = {}): Promise<Comment> {
      const json = await pacer.run(options.as, () =>
        api.json({
          method: "POST",
          path: `${issuePath(target)}/comments`,
          repo: target.repo,
          body: { body },
          ...(options.as === undefined ? {} : { identity: options.as }),
        }),
      );
      const comment = mapRestComment(json);
      // A comment that was just created has not been edited or minimized.
      return { ...comment, lastEditor: comment.author, minimized: false };
    },
  };
}

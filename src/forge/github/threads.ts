import { HostError } from "../types.js";
import type { PrRef, ReviewThread, ReviewThreads, ThreadReply } from "../types.js";
import { readConnection } from "./api.js";
import type { GitHubApi } from "./api.js";
import { at, isRecord, optInt, optSha, optString, reqArray, reqBool, reqString } from "./json.js";
import { withoutUndefined } from "./json.js";
import { graphqlActor } from "./map.js";
import { EDITED_TEXT, editState, reviewIdOf } from "./editState.js";
import type { WritePacer } from "./pacing.js";
import { pullNode, pullVariables } from "./pulls.js";

const WHAT = "GitHub response";

const COMMENT = `id ${EDITED_TEXT} createdAt state url
  pullRequestReview { fullDatabaseId databaseId commit { oid } }`;

const LIST_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved resolvedBy { login databaseId } isOutdated path line originalLine
          comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { ${COMMENT} } }
        }
      }
    }
  }
}`;

const MORE_COMMENTS_QUERY = `query($id: ID!, $after: String) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { ${COMMENT} } }
    }
  }
}`;

const REPLY = `mutation($thread: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $thread, body: $body }) {
    comment { id }
  }
}`;

const OWN_REPLIES_QUERY = `query($id: ID!) {
  node(id: $id) {
    ... on PullRequestReviewThread {
      comments(last: 100) { nodes { id body state viewerDidAuthor } }
    }
  }
}`;

const REPLY_STATE_QUERY = `query($id: ID!) {
  node(id: $id) { ... on PullRequestReviewComment { state pullRequestReview { id state } } }
}`;

const SUBMIT_REVIEW = `mutation($review: ID!) {
  submitPullRequestReview(input: { pullRequestReviewId: $review, event: COMMENT }) {
    pullRequestReview { state }
  }
}`;

const RESOLVE = `mutation($thread: ID!) {
  resolveReviewThread(input: { threadId: $thread }) { thread { isResolved } }
}`;
const UNRESOLVE = `mutation($thread: ID!) {
  unresolveReviewThread(input: { threadId: $thread }) { thread { isResolved } }
}`;

/** A comment is visible to others only once its review has been submitted. */
function published(comment: unknown): boolean {
  return reqString(comment, "state", WHAT) === "SUBMITTED";
}

/** A text as it compares after the code host stored it. */
const stored = (body: string): string => body.replace(/\r\n?/gu, "\n").trim();

/** Pure mapping of one thread node and its complete, ordered comment list. */
export function mapThread(node: unknown, comments: readonly unknown[]): ReviewThread {
  const [first, ...rest] = comments;
  const review = at(first, "pullRequestReview");
  const resolved = reqBool(node, "isResolved", WHAT);
  return withoutUndefined<ReviewThread>({
    id: reqString(node, "id", WHAT),
    resolved,
    // GitHub types it as a user, so an App that resolved a thread may be missing here.
    resolvedBy: resolved ? graphqlActor(at(node, "resolvedBy")) : undefined,
    outdated: reqBool(node, "isOutdated", WHAT),
    path: optString(node, "path", WHAT) ?? null,
    // `line` is null once the anchored code changed; the original line still locates the remark.
    line: optInt(node, "line", WHAT) ?? optInt(node, "originalLine", WHAT) ?? null,
    author: first === undefined ? null : graphqlActor(at(first, "author")),
    body: first === undefined ? "" : reqString(first, "body", WHAT),
    createdAt: first === undefined ? null : reqString(first, "createdAt", WHAT),
    ...editState(first),
    reviewId: reviewIdOf(review),
    reviewCommit: optSha(review, "commit.oid", WHAT),
    url: optString(first, "url", WHAT),
    replies: rest.map((reply) =>
      withoutUndefined<ThreadReply>({
        id: optString(reply, "id", WHAT),
        author: graphqlActor(at(reply, "author")),
        body: reqString(reply, "body", WHAT),
        published: published(reply),
        createdAt: optString(reply, "createdAt", WHAT),
        ...editState(reply),
      }),
    ),
  });
}

/**
 * Builds the review-thread service.
 *
 * - `list` returns every thread with every comment, or throws `truncated`.
 *   An unresolved thread that went unseen would let a merge through, so both
 *   the thread list and each thread's comment list are read to the end.
 * - `reply` returns only once the reply is visible to others. When the
 *   account has a pending review, GitHub files a reply into it, where nobody
 *   else can see it; the reply is therefore re-read after posting, a pending
 *   review holding it is submitted, and a reply that still is not published
 *   is an error. The same reply that an earlier call left in a pending review
 *   is published instead of being written a second time. Resolving a thread after an invisible reply would hide an
 *   unanswered remark.
 * - `setResolved` confirms the state GitHub reports after the change.
 */
export function createReviewThreads(api: GitHubApi, pacer: WritePacer): Required<ReviewThreads> {
  async function allComments(thread: unknown, repo: PrRef["repo"]): Promise<readonly unknown[]> {
    const first = readConnection(at(thread, "comments"));
    if (!first.hasNextPage) return first.nodes;
    if (first.endCursor === undefined) {
      throw new HostError("truncated", "a review thread reported more comments without a cursor");
    }
    // Re-read this thread's comments from the start: simpler than splicing
    // pages from two queries, and a thread this long is rare.
    return api.graphqlAll(
      MORE_COMMENTS_QUERY,
      { id: reqString(thread, "id", WHAT) },
      (data) => {
        if (!isRecord(data["node"])) throw new HostError("not_found", "the review thread is gone");
        return data["node"]["comments"];
      },
      { repo },
    );
  }

  async function replyState(
    id: string,
    repo: PrRef["repo"],
  ): Promise<{ state: string; review?: string }> {
    const data = await api.graphql(REPLY_STATE_QUERY, { id }, { repo });
    const node = data["node"];
    if (!isRecord(node)) throw new HostError("not_found", "the reply is gone");
    const review = optString(node, "pullRequestReview.id", WHAT);
    return { state: reqString(node, "state", WHAT), ...(review === undefined ? {} : { review }) };
  }

  /** The id of this reply when an earlier call wrote it and nobody else can see it yet. */
  async function pendingReply(
    threadId: string,
    body: string,
    repo: PrRef["repo"],
  ): Promise<string | undefined> {
    const data = await api.graphql(OWN_REPLIES_QUERY, { id: threadId }, { repo });
    if (!isRecord(data["node"])) throw new HostError("not_found", "the review thread is gone");
    const found = reqArray(data["node"], "comments.nodes", WHAT).find(
      (comment) =>
        reqString(comment, "state", WHAT) === "PENDING" &&
        reqBool(comment, "viewerDidAuthor", WHAT) &&
        stored(reqString(comment, "body", WHAT)) === stored(body),
    );
    return found === undefined ? undefined : reqString(found, "id", WHAT);
  }

  async function writeReply(threadId: string, body: string, repo: PrRef["repo"]): Promise<string> {
    const data = await pacer.run(undefined, () =>
      api.graphql(REPLY, { thread: threadId, body }, { repo }),
    );
    return reqString(data, "addPullRequestReviewThreadReply.comment.id", WHAT);
  }

  return {
    async list(pr: PrRef): Promise<ReviewThread[]> {
      const nodes = await api.graphqlAll(
        LIST_QUERY,
        pullVariables(pr),
        (data) => pullNode(data)["reviewThreads"],
        { repo: pr.repo },
      );
      const threads: ReviewThread[] = [];
      for (const node of nodes) threads.push(mapThread(node, await allComments(node, pr.repo)));
      return threads;
    },

    async reply(pr: PrRef, threadId: string, body: string): Promise<void> {
      const id =
        (await pendingReply(threadId, body, pr.repo)) ??
        (await writeReply(threadId, body, pr.repo));
      let reply = await replyState(id, pr.repo);
      if (reply.state !== "SUBMITTED" && reply.review !== undefined) {
        const review = reply.review;
        await pacer.run(undefined, () => api.graphql(SUBMIT_REVIEW, { review }, { repo: pr.repo }));
        reply = await replyState(id, pr.repo);
      }
      if (reply.state !== "SUBMITTED") {
        throw new HostError("conflict", "the reply was posted but is not visible to others yet");
      }
    },

    async setResolved(pr: PrRef, threadId: string, resolved: boolean): Promise<void> {
      const field = resolved ? "resolveReviewThread" : "unresolveReviewThread";
      const data = await pacer.run(undefined, () =>
        api.graphql(resolved ? RESOLVE : UNRESOLVE, { thread: threadId }, { repo: pr.repo }),
      );
      if (at(data, `${field}.thread.isResolved`) !== resolved) {
        throw new HostError("conflict", "GitHub did not report the requested thread state");
      }
    },
  };
}

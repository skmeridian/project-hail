import { HostError, isHostError } from "../types.js";
import type { ApprovalSummary, Comment, PrRef, RepoRef, Review, ReviewThread } from "../types.js";
import type { Target } from "../types.js";
import type { AdoContext } from "./context.js";
import { actorOf, approvalsOf, commentIdOf, conversationCommentsOf } from "./mappers.js";
import { parseCommentId, reviewThreadsOf, reviewsOf } from "./mappers.js";
import { prApiPath, prSubPath } from "./slug.js";
import { commentSchema, pullRequestSchema, threadSchema } from "./wire.js";
import type { WireThread } from "./wire.js";

/** Refuses an issue target: Azure Repos comments exist only on pull requests. */
export function prOfTarget(target: Target): PrRef {
  if (target.kind !== "pr") {
    throw new HostError(
      "unsupported",
      "Azure DevOps comments and labels exist only on pull requests",
    );
  }
  return { repo: target.repo, number: target.number };
}

/**
 * Reads of everything Azure DevOps keeps in pull request threads: general
 * comments, review threads, and (through the vote system threads) when each
 * reviewer voted. The thread list is returned whole by the service; a failed
 * read throws, so an unresolved thread is never silently missed.
 */
export class AdoConversationReads {
  constructor(private readonly ctx: AdoContext) {}

  /** Every thread of a pull request, system threads included. */
  wireThreads(pr: PrRef): Promise<WireThread[]> {
    return this.ctx.client.list(
      threadSchema,
      "pull request threads",
      prSubPath(pr, "threads"),
      {},
      { repo: pr.repo },
    );
  }

  async comments(target: Target, options: { since?: string } = {}): Promise<Comment[]> {
    const threads = await this.wireThreads(prOfTarget(target));
    return conversationCommentsOf(threads, this.ctx.loginSource, options.since);
  }

  /**
   * One comment, or null when it is gone. The pull request must be given:
   * comment ids are scoped to it. An id that is not in the adapter's
   * `<thread>-<comment>` form names no comment, so it is "gone" too.
   */
  async comment(repo: RepoRef, commentId: string, target?: Target): Promise<Comment | null> {
    if (target === undefined) {
      throw new HostError(
        "validation",
        "an Azure DevOps comment is addressed through its pull request",
      );
    }
    const id = parseCommentId(commentId);
    if (id === null) return null;
    const pr = prOfTarget(target);
    try {
      const comment = await this.ctx.client.json(
        commentSchema,
        "comment",
        "GET",
        prSubPath(pr, `threads/${String(id.threadId)}/comments/${String(id.commentId)}`),
        {},
        undefined,
        { repo },
      );
      if (comment.isDeleted === true) return null;
      return {
        id: commentIdOf(id.threadId, comment.id),
        author: actorOf(comment.author, this.ctx.loginSource),
        body: comment.content ?? "",
        createdAt: comment.publishedDate ?? "",
        ...(comment.lastUpdatedDate == null ? {} : { updatedAt: comment.lastUpdatedDate }),
      };
    } catch (err) {
      if (isHostError(err, "not_found")) return null;
      throw err;
    }
  }

  async threads(pr: PrRef): Promise<ReviewThread[]> {
    return reviewThreadsOf(await this.wireThreads(pr), this.ctx.loginSource);
  }

  /** Reviewer votes as approvals. No record names a commit; see `approvalsOf`. */
  async approvals(pr: PrRef): Promise<ApprovalSummary> {
    const wire = await this.ctx.client.json(
      pullRequestSchema,
      "pull request",
      "GET",
      prApiPath(pr),
      {},
      undefined,
      { repo: pr.repo },
    );
    const threads = await this.wireThreads(pr);
    return approvalsOf(wire.reviewers ?? [], threads, wire.creationDate, this.ctx.loginSource);
  }

  async reviews(pr: PrRef): Promise<Review[]> {
    return reviewsOf(await this.approvals(pr));
  }
}

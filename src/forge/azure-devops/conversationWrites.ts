import { HostError } from "../types.js";
import type { Comment, ForgeIdentity, PrRef, Sha, Target } from "../types.js";
import type { AdoContext } from "./context.js";
import { prOfTarget } from "./conversationReads.js";
import type { AdoConversationReads } from "./conversationReads.js";
import { actorOf, commentIdOf, isResolvedStatus, voteState } from "./mappers.js";
import type { AdoPullRequestReads } from "./prReads.js";
import { prSubPath } from "./slug.js";
import { commentSchema, reviewerSchema, threadSchema } from "./wire.js";

/** The thread status the adapter writes when it resolves a thread. */
export const RESOLVED_STATUS = "fixed";

/** The thread status the adapter writes when it reopens a thread. */
export const UNRESOLVED_STATUS = "active";

/**
 * The status of a thread the bot opens for its own comment. A general comment
 * is a resolvable thread in Azure DevOps, so a notice posted as `active`
 * would count as an unresolved review thread and block the very merge it
 * reports on.
 */
export const BOT_COMMENT_STATUS = "closed";

const VOTE_APPROVE = 10;
const VOTE_NONE = 0;
const IDENTITY_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu;

/**
 * Writes to threads and reviewers: comments, replies, thread status, votes
 * and reviewer requests. Each reads the current state first and does nothing
 * when the state is already what was asked for, so a repeated job is harmless.
 */
export class AdoConversationWrites {
  constructor(
    private readonly ctx: AdoContext,
    private readonly prs: AdoPullRequestReads,
    private readonly conversation: AdoConversationReads,
    /** Identity id of the bot account, which is the reviewer the bot votes as. */
    private readonly botId: string,
  ) {}

  /** Posts a general comment as a new, already closed thread. The caller has passed `body` through the outbound guard. */
  async post(target: Target, body: string, options: { as?: ForgeIdentity } = {}): Promise<Comment> {
    const pr = prOfTarget(target);
    const thread = await this.ctx.client.json(
      threadSchema,
      "thread",
      "POST",
      prSubPath(pr, "threads"),
      {},
      {
        comments: [{ parentCommentId: 0, content: body, commentType: "text" }],
        status: BOT_COMMENT_STATUS,
      },
      { repo: pr.repo, ...(options.as === undefined ? {} : { identity: options.as }) },
    );
    const first = thread.comments?.[0];
    if (first === undefined) {
      throw new HostError("validation", "the service created a thread without its comment");
    }
    return {
      id: commentIdOf(thread.id, first.id),
      author: actorOf(first.author, this.ctx.loginSource),
      body: first.content ?? body,
      createdAt: first.publishedDate ?? thread.publishedDate ?? "",
    };
  }

  /** Replies in a thread. The reply is visible to everyone once the call returns; the service has no pending replies. */
  async reply(pr: PrRef, threadId: string, body: string): Promise<void> {
    const id = threadNumber(threadId);
    const thread = (await this.conversation.wireThreads(pr)).find((t) => t.id === id);
    if (thread === undefined || thread.isDeleted === true) {
      throw new HostError("not_found", "the review thread does not exist");
    }
    const first = [...(thread.comments ?? [])].sort((a, b) => a.id - b.id)[0];
    await this.ctx.client.json(
      commentSchema,
      "comment",
      "POST",
      prSubPath(pr, `threads/${String(id)}/comments`),
      {},
      { content: body, parentCommentId: first?.id ?? 0, commentType: "text" },
      { repo: pr.repo },
    );
  }

  /** Marks a thread resolved (`fixed`) or unresolved (`active`). A thread already in that state is left alone, keeping a human's `wontFix` or `byDesign`. */
  async setResolved(pr: PrRef, threadId: string, resolved: boolean): Promise<void> {
    const id = threadNumber(threadId);
    const thread = (await this.conversation.wireThreads(pr)).find((t) => t.id === id);
    if (thread === undefined || thread.isDeleted === true) {
      throw new HostError("not_found", "the review thread does not exist");
    }
    if (isResolvedStatus(thread.status ?? "") === resolved) return;
    const updated = await this.ctx.client.json(
      threadSchema,
      "thread",
      "PATCH",
      prSubPath(pr, `threads/${String(id)}`),
      {},
      { status: resolved ? RESOLVED_STATUS : UNRESOLVED_STATUS },
      { repo: pr.repo },
    );
    if (isResolvedStatus(updated.status ?? "") !== resolved) {
      throw new HostError("validation", "the service did not change the thread status");
    }
  }

  /**
   * Votes "approved" as the bot. A vote carries no text, so a non-empty
   * `body` is posted as a comment after the vote. With `expectedHead` the
   * head is re-read immediately before voting and a different head is
   * `head_moved`; the service itself does not bind a vote to a commit.
   */
  async approve(pr: PrRef, body: string, options: { expectedHead?: Sha } = {}): Promise<void> {
    const wire = await this.prs.wire(pr);
    if (wire.status !== "active") {
      throw new HostError("validation", "only an open pull request can be approved");
    }
    const head = wire.lastMergeSourceCommit?.commitId.toLowerCase();
    if (options.expectedHead !== undefined && head !== options.expectedHead.toLowerCase()) {
      throw new HostError(
        "head_moved",
        "the pull request head is not the commit that was reviewed",
      );
    }
    const botId = this.botId.toLowerCase();
    const mine = (wire.reviewers ?? []).find((r) => (r.id ?? "").toLowerCase() === botId);
    if (voteState(mine?.vote) === "approved") return;
    await this.vote(pr, this.botId, VOTE_APPROVE, "bot");
    if (body.trim() !== "") await this.post({ kind: "pr", ...pr }, body);
  }

  /**
   * Adds reviewers who are not on the pull request yet. Accounts are named by
   * identity id; the adapter cannot turn a sign-in name into an id. An
   * existing reviewer is skipped, because adding one again would reset their
   * vote.
   */
  async requestReview(
    pr: PrRef,
    logins: readonly string[],
    options: { as?: ForgeIdentity } = {},
  ): Promise<void> {
    for (const login of logins) {
      if (!IDENTITY_ID.test(login)) {
        throw new HostError("validation", "an Azure DevOps reviewer is requested by identity id");
      }
    }
    const wire = await this.prs.wire(pr);
    const present = new Set((wire.reviewers ?? []).map((r) => (r.id ?? "").toLowerCase()));
    for (const login of logins) {
      if (present.has(login.toLowerCase())) continue;
      await this.vote(pr, login, VOTE_NONE, options.as ?? "bot");
    }
  }

  private async vote(
    pr: PrRef,
    reviewerId: string,
    vote: number,
    as: ForgeIdentity,
  ): Promise<void> {
    await this.ctx.client.json(
      reviewerSchema,
      "reviewer",
      "PUT",
      prSubPath(pr, `reviewers/${encodeURIComponent(reviewerId)}`),
      {},
      { vote, id: reviewerId },
      { repo: pr.repo, identity: as },
    );
  }
}

function threadNumber(threadId: string): number {
  if (!/^[1-9][0-9]*$/u.test(threadId)) {
    throw new HostError("validation", "an Azure DevOps thread id is a positive integer");
  }
  return Number(threadId);
}

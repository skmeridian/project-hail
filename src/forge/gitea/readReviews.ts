import { sameActor, wasEdited } from "../types.js";
import type { ApprovalRecord, ApprovalSummary, EditState, PrRef, Review } from "../types.js";
import type { ReviewThread, ReviewThreads, Reviews } from "../types.js";
import { assertOwnRepo } from "./context.js";
import type { GiteaContext } from "./context.js";
import { toReview, toReviewComment } from "./mappers.js";
import type { WireReviewComment } from "./mappers.js";
import { listAll } from "./paginate.js";
import { pullPath } from "./readPulls.js";
import { asWire, int, optInt } from "./wire.js";

/** The read half of {@link Reviews}. */
export type ReviewReads = Pick<Reviews, "list" | "approvals">;
/** The read half of {@link ReviewThreads}. */
export type ThreadReads = Pick<ReviewThreads, "list">;

function byTimeThenId<T extends { readonly at: string; readonly id: number }>(a: T, b: T): number {
  const delta = Date.parse(a.at) - Date.parse(b.at);
  return Number.isNaN(delta) || delta === 0 ? a.id - b.id : delta;
}

/**
 * Reduces reviews to each reviewer's current position: their newest review
 * that approved, requested changes or was dismissed. A comment-only review
 * does not withdraw an earlier verdict; a dismissed one leaves no position.
 * The verdict is `changes_requested` if anyone's position is, else `approved`
 * if anyone approved, else `none`. Whether an approval is required at all is
 * branch-protection policy this summary does not claim to know.
 */
export function summariseApprovals(reviews: readonly Review[]): ApprovalSummary {
  const ordered = [...reviews].sort((a, b) =>
    byTimeThenId({ at: a.submittedAt, id: Number(a.id) }, { at: b.submittedAt, id: Number(b.id) }),
  );
  const latest = new Map<string, Review>();
  for (const review of ordered) {
    if (review.state === "commented" || review.state === "pending") continue;
    latest.set(review.author.login.toLowerCase(), review);
  }
  const approvers: ApprovalRecord[] = [];
  // `ordered` is oldest first, so the records come out in the order the verdicts were given.
  for (const review of ordered) {
    if (latest.get(review.author.login.toLowerCase()) !== review) continue;
    if (review.state !== "approved" && review.state !== "changes_requested") continue;
    approvers.push({
      approver: review.author,
      state: review.state,
      ...(review.commit === undefined ? {} : { commit: review.commit }),
      at: review.submittedAt,
    });
  }
  const state = approvers.some((record) => record.state === "changes_requested")
    ? "changes_requested"
    : approvers.length > 0
      ? "approved"
      : "none";
  return { state, approvers };
}

interface ReviewWithComments {
  readonly review: Review;
  readonly comments: readonly WireReviewComment[];
}

/** Whether a comment was changed, by its times: the API names no editor. */
function editState(comment: WireReviewComment): EditState {
  const edited = wasEdited(comment);
  return edited === undefined ? {} : { edited };
}

/**
 * Groups review comments into threads. The API has no thread object, so a
 * thread is every comment on the same file and line, oldest first; its id is
 * the id of its first comment, which is what the reply and resolve endpoints
 * take. A thread is resolved only when every comment in it is marked
 * resolved, so anything ambiguous reads as unresolved.
 */
export function groupThreads(reviews: readonly ReviewWithComments[]): ReviewThread[] {
  interface Entry {
    readonly comment: WireReviewComment;
    readonly review: Review;
  }
  const groups = new Map<string, Entry[]>();
  for (const { review, comments } of reviews) {
    for (const comment of comments) {
      const key = `${comment.path}\n${String(comment.line)}`;
      const group = groups.get(key) ?? [];
      group.push({ comment, review });
      groups.set(key, group);
    }
  }
  const threads: ReviewThread[] = [];
  for (const group of groups.values()) {
    group.sort((a, b) =>
      byTimeThenId(
        { at: a.comment.createdAt ?? "", id: a.comment.id },
        { at: b.comment.createdAt ?? "", id: b.comment.id },
      ),
    );
    const first = group[0];
    if (first === undefined) continue;
    const resolved = group.every((entry) => entry.comment.resolved);
    threads.push({
      id: String(first.comment.id),
      resolved,
      ...(resolved ? { resolvedBy: sameActor(group.map(({ comment }) => comment.resolver)) } : {}),
      path: first.comment.path === "" ? null : first.comment.path,
      line: first.comment.line,
      author: first.comment.author,
      body: first.comment.body,
      createdAt: first.comment.createdAt,
      ...editState(first.comment),
      reviewId: first.review.id,
      ...(first.review.commit === undefined ? {} : { reviewCommit: first.review.commit }),
      replies: group.slice(1).map((entry) => ({
        id: String(entry.comment.id),
        author: entry.comment.author,
        body: entry.comment.body,
        // Comments of a pending review are visible to their author only.
        published: entry.review.state !== "pending",
        ...(entry.comment.createdAt === null ? {} : { createdAt: entry.comment.createdAt }),
        ...editState(entry.comment),
      })),
    });
  }
  return threads.sort((a, b) => Number(a.id) - Number(b.id));
}

async function listRaw(context: GiteaContext, pr: PrRef): Promise<unknown[]> {
  assertOwnRepo(context, pr.repo);
  return listAll(context, pullPath(pr, "/reviews"), { repo: pr.repo });
}

/** Review reads. */
export function createReviewReads(context: GiteaContext): ReviewReads {
  const list = async (pr: PrRef): Promise<Review[]> =>
    (await listRaw(context, pr)).map(toReview).filter((review) => review !== null);
  return {
    list,
    async approvals(pr: PrRef): Promise<ApprovalSummary> {
      return summariseApprovals(await list(pr));
    },
  };
}

/**
 * Review thread reads. Costs one request per review that has comments, since
 * comments are only listed per review. Any failure fails the whole list: a
 * partial list would let an unresolved thread go unseen.
 */
export function createThreadReads(context: GiteaContext): ThreadReads {
  return {
    async list(pr: PrRef): Promise<ReviewThread[]> {
      const collected: ReviewWithComments[] = [];
      for (const raw of await listRaw(context, pr)) {
        const review = toReview(raw);
        if (review === null) continue;
        const wire = asWire(raw, "review");
        // Skip the request only on an explicit zero; an absent count is not "none".
        if (optInt(wire, "comments_count") === 0) continue;
        const comments = await listAll(
          context,
          pullPath(pr, `/reviews/${String(int(wire, "id", "review"))}/comments`),
          { repo: pr.repo, paged: false },
        );
        collected.push({ review, comments: comments.map(toReviewComment) });
      }
      return groupThreads(collected);
    },
  };
}

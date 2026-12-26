import { HostError, isHostError, wasEdited } from "../types.js";
import type {
  ApprovalRecord,
  ApprovalSummary,
  Comment,
  Comments,
  EditState,
  PrRef,
} from "../types.js";
import type { Review, ReviewThread, ReviewThreads, Reviews, Target } from "../types.js";
import type { BitbucketClient } from "./client.js";
import { numericId, prPath } from "./config.js";
import { participantsOf } from "./pulls.js";
import { asRecord, asString, bareUuid, dig, digString, needId } from "./wire.js";
import { toActor, toActorOrNull, toComment } from "./wire.js";
import type { Wire } from "./wire.js";

/** The read half of {@link Comments}. */
export type CommentReads = Pick<Comments, "list" | "get">;
/** The read half of {@link ReviewThreads}. */
export type ThreadReads = Pick<ReviewThreads, "list">;
/** The read half of {@link Reviews}. */
export type ReviewReads = Pick<Reviews, "list" | "approvals">;

/** Bitbucket keeps issues in a separate, optional tracker that this adapter does not drive. */
export function prOf(target: Target): PrRef {
  if (target.kind !== "pr") {
    throw new HostError("unsupported", "bitbucket: only pull request targets are supported");
  }
  return { repo: target.repo, number: target.number };
}

interface Discussion {
  /** Top-level comments with no code anchor, and their replies: the conversation. */
  readonly conversation: readonly Wire[];
  /** One entry per top-level inline comment, with its replies oldest first. */
  readonly threads: readonly { readonly root: Wire; readonly replies: readonly Wire[] }[];
}

/**
 * Reads every comment of a pull request once and splits it. Bitbucket has one
 * comment collection: a comment with `inline` is anchored to code, a comment
 * with `parent` is a reply. A thread is a top-level inline comment plus every
 * reply below it; everything else is conversation. Deleted comments are left
 * out, and so are replies whose thread root is gone.
 */
async function readDiscussion(client: BitbucketClient, pr: PrRef): Promise<Discussion> {
  const path = `${prPath(client.options, pr)}/comments?pagelen=50`;
  const all = (await client.list(path, pr.repo)).filter((raw) => raw["deleted"] !== true);
  const byId = new Map<number, Wire>();
  for (const raw of all) byId.set(needId(raw["id"], "comment.id"), raw);

  const rootOf = (raw: Wire): Wire | null => {
    let current = raw;
    // Bounded walk: a cycle in the parent links cannot hang the read.
    for (let depth = 0; depth < 1000; depth += 1) {
      const parentId = dig(current, "parent", "id");
      if (parentId === null) return current;
      const parent = typeof parentId === "number" ? byId.get(parentId) : undefined;
      if (parent === undefined) return null;
      current = parent;
    }
    return null;
  };

  const conversation: Wire[] = [];
  const threads = new Map<Wire, Wire[]>();
  for (const raw of all) {
    const root = rootOf(raw);
    if (root === null) continue;
    if (asRecord(root["inline"]) === null) conversation.push(raw);
    else if (root === raw) threads.set(root, threads.get(root) ?? []);
    else threads.set(root, [...(threads.get(root) ?? []), raw]);
  }
  return {
    conversation,
    threads: [...threads].map(([root, replies]) => ({ root, replies })),
  };
}

/** Whether a comment was changed, by its times: Bitbucket names no editor. */
function editState(raw: Wire): EditState {
  const [createdAt, updatedAt] = [asString(raw["created_on"]), asString(raw["updated_on"])];
  const edited = wasEdited({ createdAt, updatedAt });
  return edited === undefined ? {} : { edited };
}

function timeOf(raw: Wire): { readonly createdAt?: string } {
  const createdAt = asString(raw["created_on"]);
  return createdAt === null ? {} : { createdAt };
}

function toThread(root: Wire, replies: readonly Wire[]): ReviewThread {
  const line = dig(root, "inline", "to") ?? dig(root, "inline", "from");
  const resolution = asRecord(root["resolution"]);
  return {
    id: String(needId(root["id"], "comment.id")),
    // Resolved only when Bitbucket attached a resolution object; anything else is unresolved.
    resolved: resolution !== null,
    ...(resolution === null
      ? {}
      : { resolvedBy: toActorOrNull(resolution["user"], "comment.resolution.user") }),
    path: digString(root, "inline", "path"),
    line: typeof line === "number" ? line : null,
    author: toActorOrNull(root["user"], "comment.user"),
    body: digString(root, "content", "raw") ?? "",
    createdAt: asString(root["created_on"]),
    ...editState(root),
    replies: replies.map((reply) => ({
      id: String(needId(reply["id"], "comment.id")),
      author: toActorOrNull(reply["user"], "comment.user"),
      body: digString(reply, "content", "raw") ?? "",
      // A pending comment is a draft only its author can see.
      published: reply["pending"] !== true,
      ...timeOf(reply),
      ...editState(reply),
    })),
  };
}

/** Conversation comment reads. Inline comments are review threads and are not listed here. */
export function createCommentReads(client: BitbucketClient): CommentReads {
  return {
    async list(target, options = {}) {
      const { conversation } = await readDiscussion(client, prOf(target));
      const comments = conversation.map(toComment);
      const since = options.since === undefined ? null : Date.parse(options.since);
      if (since === null) return comments;
      if (Number.isNaN(since)) {
        throw new HostError("validation", "bitbucket: since is not a timestamp");
      }
      return comments.filter((comment) => Date.parse(comment.createdAt) >= since);
    },
    async get(_repo, commentId, target): Promise<Comment | null> {
      if (target === undefined) {
        throw new HostError(
          "validation",
          "bitbucket: a comment is addressed through its pull request",
        );
      }
      const pr = prOf(target);
      const path = `${prPath(client.options, pr)}/comments/${numericId(commentId, "comment")}`;
      try {
        const raw = await client.getObject(path, pr.repo);
        return raw["deleted"] === true ? null : toComment(raw);
      } catch (err) {
        if (isHostError(err, "not_found")) return null;
        throw err;
      }
    },
  };
}

/** Review thread reads: every inline comment thread, or `truncated`. */
export function createThreadReads(client: BitbucketClient): ThreadReads {
  return {
    async list(pr) {
      const { threads } = await readDiscussion(client, pr);
      return threads.map(({ root, replies }) => toThread(root, replies));
    },
  };
}

function positions(raw: Wire): ApprovalRecord[] {
  const out: ApprovalRecord[] = [];
  for (const participant of participantsOf(raw)) {
    const state = participant["state"];
    if (state !== "approved" && state !== "changes_requested") continue;
    out.push({
      approver: toActor(participant["user"], "participant.user"),
      state,
      // Bitbucket records no commit for an approval, so none is claimed.
      at: asString(participant["participated_on"]) ?? "",
    });
  }
  return out;
}

/**
 * Review reads. Bitbucket has no review objects, only each participant's
 * current position, so a "review" here is that position. No approval names a
 * commit (`approvals: "unbound"`): Hail's own verdict table binds to the head.
 */
export function createReviewReads(client: BitbucketClient): ReviewReads {
  const read = (pr: PrRef): Promise<Wire> => client.getObject(prPath(client.options, pr), pr.repo);
  return {
    async list(pr): Promise<Review[]> {
      return positions(await read(pr)).map((record) => ({
        id: `${bareUuid(record.approver.login)}.${record.state}`,
        author: record.approver,
        state: record.state,
        body: "",
        submittedAt: record.at,
      }));
    },
    async approvals(pr): Promise<ApprovalSummary> {
      const approvers = positions(await read(pr));
      const state = approvers.some((record) => record.state === "changes_requested")
        ? "changes_requested"
        : approvers.some((record) => record.state === "approved")
          ? "approved"
          : "none";
      return { state, approvers };
    },
  };
}

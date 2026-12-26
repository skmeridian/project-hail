import type { Actor, ApprovalRecord, ApprovalState, ApprovalSummary } from "../types.js";
import type { ChangedFile, Comment, EditState, Mergeability, PrState, Review } from "../types.js";
import type { ReviewThread, ThreadReply } from "../types.js";
import type { WireComment, WireIdentity, WirePullRequest, WireReviewer } from "./wire.js";
import type { WireThread } from "./wire.js";

/**
 * Pure translations from Azure DevOps shapes to Hail's forge-neutral domain
 * types. No IO: every function takes decoded data and returns data, so each
 * mapping rule is unit-tested without a transport.
 */

/**
 * Which identity field becomes `Actor.login`. `unique-name` is the sign-in
 * name the service shows (falling back to the id when absent); `id` is the
 * immutable identity id. Allowlists must be written in the same form.
 */
export type AdoLoginSource = "unique-name" | "id";

/**
 * The stable account id (`Actor.id`) of an identity: its `id` in lower case,
 * so one account has one spelling in role lists. Undefined when the identity
 * carries none; an actor without an id holds no role.
 */
export function accountIdOf(identity: WireIdentity | null | undefined): string | undefined {
  const id = (identity?.id ?? "").trim().toLowerCase();
  return id === "" ? undefined : id;
}

/**
 * The account behind an identity. A display name is never used as a login: it
 * is not unique and its owner can change it, so trusting it would let one
 * account pass for another. An identity with no usable field gets an empty
 * login, which matches no allowlist.
 *
 * `id` is always the identity id, whichever field the login is taken from:
 * the sign-in name can be changed, the id cannot.
 */
export function actorOf(identity: WireIdentity | null | undefined, source: AdoLoginSource): Actor {
  const unique = identity?.uniqueName ?? "";
  const accountId = accountIdOf(identity);
  const id = accountId === undefined ? {} : { id: accountId };
  if (source === "unique-name" && unique !== "") return { login: unique, ...id };
  return { login: identity?.id ?? "", ...id };
}

/** Whether the content was changed since it was posted, where the service gives both times. */
function contentEdited(comment: WireComment): EditState {
  const published = comment.publishedDate ?? "";
  const updated = comment.lastContentUpdatedDate ?? "";
  if (published === "" || updated === "") return {};
  const a = Date.parse(published);
  const b = Date.parse(updated);
  return { edited: Number.isNaN(a) || Number.isNaN(b) ? published !== updated : a !== b };
}

/**
 * One thread comment as a conversation comment.
 *
 * Edit state: the service reports when a comment's CONTENT was last updated
 * (`lastContentUpdatedDate`) apart from when anything about it last changed.
 * When that and the publication time are both present, `edited` says whether
 * they differ. When either is missing, `edited` is left out and the state
 * falls to the shared timestamp rule; with no `lastUpdatedDate` either it is
 * unknown. The service never names the editor, so an edited comment is never
 * a command.
 */
export function commentOf(
  threadId: number,
  comment: WireComment,
  source: AdoLoginSource,
  fallbackCreatedAt = "",
): Comment {
  const published = comment.publishedDate ?? "";
  return {
    id: commentIdOf(threadId, comment.id),
    author: actorOf(comment.author, source),
    body: comment.content ?? "",
    createdAt: published === "" ? fallbackCreatedAt : published,
    ...(comment.lastUpdatedDate == null ? {} : { updatedAt: comment.lastUpdatedDate }),
    ...contentEdited(comment),
  };
}

/** `active` is open, `completed` is merged, anything else is closed. An unknown status is never "open". */
export function prStateOf(status: string): PrState {
  if (status === "active") return "open";
  if (status === "completed") return "merged";
  return "closed";
}

/** Names of the labels on a pull request, leaving out definitions the service marks inactive. */
export function labelNamesOf(
  labels: readonly { name: string; active?: boolean | null | undefined }[],
): string[] {
  return labels.filter((label) => label.active !== false).map((label) => label.name);
}

/**
 * Mergeability from the service's last test merge. Only `succeeded` means "no
 * conflicts"; a merge that is queued, not yet attempted or failed for an
 * unknown reason is `unknown`, never `none`.
 */
export function mergeabilityOf(pr: WirePullRequest): Mergeability {
  const raw = pr.mergeStatus ?? "notSet";
  switch (raw) {
    case "succeeded":
      return { conflicts: "none", hostVerdict: "clean", raw };
    case "conflicts":
      return { conflicts: "conflicting", hostVerdict: "blocked", raw };
    case "rejectedByPolicy":
      return { conflicts: "none", hostVerdict: "blocked", raw };
    default:
      return { conflicts: "unknown", hostVerdict: "unknown", raw };
  }
}

/** A reviewer's position from their vote: positive approves, negative requests changes, zero is no position. */
export function voteState(
  vote: number | null | undefined,
): "approved" | "changes_requested" | null {
  if (vote === undefined || vote === null || vote === 0) return null;
  return vote > 0 ? "approved" : "changes_requested";
}

const VOTE_THREAD = "VoteUpdate";

function propertyValue(thread: WireThread, name: string): string | null {
  const entry = thread.properties?.[name];
  if (typeof entry !== "object" || entry === null || !("$value" in entry)) return null;
  const value = entry.$value;
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

/**
 * When each identity last voted, read from the system threads the service
 * writes for a vote. Best effort: a missing entry only means the time is
 * unknown, never that there was no vote.
 */
export function voteTimes(threads: readonly WireThread[]): Map<string, string> {
  const times = new Map<string, string>();
  for (const thread of threads) {
    if (propertyValue(thread, "CodeReviewThreadType") !== VOTE_THREAD) continue;
    const voter = propertyValue(thread, "CodeReviewVotedByTfId")?.toLowerCase();
    const at = thread.publishedDate ?? "";
    if (voter === undefined || at === "") continue;
    const known = times.get(voter);
    if (known === undefined || Date.parse(at) > Date.parse(known)) times.set(voter, at);
  }
  return times;
}

function votingReviewers(reviewers: readonly WireReviewer[]): WireReviewer[] {
  // A group's vote only mirrors a member's vote, and a declined reviewer has no position.
  return reviewers.filter((r) => r.isContainer !== true && r.hasDeclined !== true);
}

/**
 * Approvals from reviewer votes. Azure DevOps does not record which commit a
 * vote was cast on, so no record carries a commit: an approval here binds to
 * nothing by itself and the host must bind it some other way.
 *
 * State: any negative vote is `changes_requested`; otherwise any positive vote
 * is `approved`; otherwise a required reviewer who has not voted makes it
 * `review_required`; otherwise `none`.
 */
export function approvalsOf(
  reviewers: readonly WireReviewer[],
  threads: readonly WireThread[],
  fallbackTime: string,
  source: AdoLoginSource,
): ApprovalSummary {
  const times = voteTimes(threads);
  const approvers: ApprovalRecord[] = [];
  for (const reviewer of votingReviewers(reviewers)) {
    const state = voteState(reviewer.vote);
    if (state === null) continue;
    const at = times.get((reviewer.id ?? "").toLowerCase()) ?? fallbackTime;
    approvers.push({ approver: actorOf(reviewer, source), state, at });
  }
  let state: ApprovalState = "none";
  if (approvers.some((a) => a.state === "changes_requested")) state = "changes_requested";
  else if (approvers.length > 0) state = "approved";
  else if (reviewers.some((r) => r.isRequired === true && voteState(r.vote) === null)) {
    state = "review_required";
  }
  return { state, approvers };
}

/** Votes presented as reviews. A vote has no body and no commit. */
export function reviewsOf(summary: ApprovalSummary): Review[] {
  return summary.approvers.map((record) => ({
    id: `vote-${record.approver.login}`,
    author: record.approver,
    state: record.state,
    body: "",
    submittedAt: record.at,
  }));
}

const RESOLVED_STATUSES = new Set(["fixed", "wontFix", "closed", "byDesign"]);

/** True only for the statuses the service documents as resolved or closed; `active`, `pending` and anything unknown are unresolved. */
export function isResolvedStatus(status: string): boolean {
  return RESOLVED_STATUSES.has(status);
}

function humanComments(thread: WireThread): WireComment[] {
  return (thread.comments ?? [])
    .filter((c) => c.isDeleted !== true && c.commentType !== "system")
    .sort((a, b) => a.id - b.id);
}

/**
 * Review threads: every live thread that is attached to a file, has a status
 * and holds at least one comment written by an account. System threads
 * (votes, pushes, merge attempts) carry no status and are left out. A thread
 * without a file is a conversation comment, not a review thread; where an
 * organization wants those resolved too, its comment-resolution branch policy
 * reports that through the policy checks.
 */
export function reviewThreadsOf(
  threads: readonly WireThread[],
  source: AdoLoginSource,
): ReviewThread[] {
  const result: ReviewThread[] = [];
  for (const thread of threads) {
    const status = thread.status ?? "";
    const comments = humanComments(thread);
    const first = comments[0];
    const context = thread.threadContext;
    const path = repoPath(context?.filePath);
    if (thread.isDeleted === true || status === "" || first === undefined || path === null) {
      continue;
    }
    const replies: ThreadReply[] = comments.slice(1).map((c) => ({
      id: commentIdOf(thread.id, c.id),
      author: c.author == null ? null : actorOf(c.author, source),
      body: c.content ?? "",
      published: true,
      ...(c.publishedDate == null ? {} : { createdAt: c.publishedDate }),
      ...contentEdited(c),
    }));
    result.push({
      id: String(thread.id),
      resolved: isResolvedStatus(status),
      path,
      line: context?.rightFileStart?.line ?? context?.leftFileStart?.line ?? null,
      author: first.author == null ? null : actorOf(first.author, source),
      body: first.content ?? "",
      createdAt: first.publishedDate ?? thread.publishedDate ?? null,
      ...contentEdited(first),
      replies,
    });
  }
  return result;
}

/** The id Hail uses for one comment: thread id and comment id, since comment ids are only unique within a pull request thread list. */
export function commentIdOf(threadId: number, commentId: number): string {
  return `${String(threadId)}-${String(commentId)}`;
}

/** Splits an id written by {@link commentIdOf}, or returns null for anything else. */
export function parseCommentId(id: string): { threadId: number; commentId: number } | null {
  const match = /^([1-9][0-9]*)-([1-9][0-9]*)$/u.exec(id);
  if (match === null) return null;
  return { threadId: Number(match[1]), commentId: Number(match[2]) };
}

/**
 * Conversation comments: the comments of threads that are not attached to a
 * file, oldest first. Azure DevOps has no separate conversation list; a
 * general comment is a thread without a file.
 */
export function conversationCommentsOf(
  threads: readonly WireThread[],
  source: AdoLoginSource,
  since?: string,
): Comment[] {
  const floor = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
  const result: Comment[] = [];
  for (const thread of threads) {
    if (thread.isDeleted === true || repoPath(thread.threadContext?.filePath) !== null) continue;
    for (const c of humanComments(thread)) {
      const createdAt = c.publishedDate ?? thread.publishedDate ?? "";
      if (Date.parse(createdAt) < floor) continue;
      result.push(commentOf(thread.id, c, source, createdAt));
    }
  }
  return result.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/** A repository-relative path without the leading slash the service writes, or null when there is none. */
export function repoPath(path: string | null | undefined): string | null {
  if (path === undefined || path === null || path === "") return null;
  return path.replace(/^\/+/u, "");
}

/** The change status for a documented `VersionControlChangeType`; combined values such as `edit, rename` are read by their parts. */
export function changeStatusOf(changeType: string): ChangedFile["status"] {
  const parts = changeType.split(",").map((part) => part.trim().toLowerCase());
  if (parts.includes("delete")) return "removed";
  if (
    parts.includes("rename") ||
    parts.includes("sourcerename") ||
    parts.includes("targetrename")
  ) {
    return "renamed";
  }
  if (parts.includes("add") || parts.includes("undelete")) return "added";
  if (parts.includes("edit")) return "modified";
  return "other";
}

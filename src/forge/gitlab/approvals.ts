import type { Actor, ApprovalRecord, ApprovalState, ApprovalSummary } from "../types.js";
import type { Review } from "../types.js";
import { actorOf } from "./map.js";
import { asObject, list, optBool, optInt, str } from "./wire.js";

interface ReviewerEntry {
  readonly actor: Actor;
  readonly state: string;
  readonly at: string;
}

function reviewerEntries(reviewers: readonly unknown[]): ReviewerEntry[] {
  return reviewers.map((item) => {
    const entry = asObject(item, "reviewer");
    return {
      actor: actorOf(entry["user"], "reviewer user"),
      state: str(entry, "state", "reviewer"),
      at: str(entry, "created_at", "reviewer"),
    };
  });
}

/**
 * Approvals normalised from the approvals answer and the reviewers list.
 *
 * - A reviewer in state `requested_changes` makes the verdict `changes_requested`, whatever else holds.
 * - `approved` needs at least one approver: an instance with no approval rules reports
 *   `approved: true` with nobody having approved, and that reads as `none`, not as an approval.
 * - Records carry no commit, because the API does not return the commit an approval was given on.
 */
export function approvalSummaryOf(
  approvals: unknown,
  reviewers: readonly unknown[],
): ApprovalSummary {
  const answer = asObject(approvals, "approvals");
  const approvers: ApprovalRecord[] = list(answer, "approved_by").map((item) => {
    const entry = asObject(item, "approval");
    return {
      approver: actorOf(entry["user"], "approver"),
      state: "approved",
      at: str(entry, "approved_at", "approval"),
    };
  });
  const objections: ApprovalRecord[] = reviewerEntries(reviewers)
    .filter((entry) => entry.state === "requested_changes")
    .map((entry) => ({
      approver: entry.actor,
      state: "changes_requested",
      at: entry.at,
    }));
  const approved = optBool(answer, "approved") === true;
  const state: ApprovalState =
    objections.length > 0
      ? "changes_requested"
      : approved && approvers.length > 0
        ? "approved"
        : !approved && (optInt(answer, "approvals_left") ?? 0) > 0
          ? "review_required"
          : "none";
  return { state, approvers: [...approvers, ...objections] };
}

/**
 * GitLab has no review objects, so reviews are derived: one per approval and
 * one per reviewer who requested changes or finished a review. Ids are
 * synthetic (`approval:<user>`, `reviewer:<user>`) and no review names a
 * commit. A reviewer entry's time is when the reviewer was added, the only
 * time the API gives.
 */
export function reviewsOf(approvals: unknown, reviewers: readonly unknown[]): Review[] {
  const answer = asObject(approvals, "approvals");
  const approved: Review[] = list(answer, "approved_by").map((item) => {
    const entry = asObject(item, "approval");
    const author = actorOf(entry["user"], "approver");
    return {
      id: `approval:${author.login}`,
      author,
      state: "approved",
      body: "",
      submittedAt: str(entry, "approved_at", "approval"),
    };
  });
  const others: Review[] = reviewerEntries(reviewers)
    .filter((entry) => entry.state === "requested_changes" || entry.state === "reviewed")
    .map((entry) => ({
      id: `reviewer:${entry.actor.login}`,
      author: entry.actor,
      state: entry.state === "reviewed" ? "commented" : "changes_requested",
      body: "",
      submittedAt: entry.at,
    }));
  return [...approved, ...others];
}

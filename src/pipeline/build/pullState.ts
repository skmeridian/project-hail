import type { Read } from "./facts.js";

/** The state and safe explanation used when an issue build opens its pull request. */
export interface OpenState {
  readonly state: "ready" | "draft";
  readonly reason: string;
}

/** Unread review policy stays a draft, so an uncertain pull request cannot notify reviewers. */
export function pullRequestState(reviewRequired: Read<boolean>): OpenState {
  if (!reviewRequired.ok || !reviewRequired.value) {
    const reason = reviewRequired.ok
      ? "No review is required, so the pull request is a draft."
      : "Whether a review is required could not be read, so the pull request stays a draft.";
    return { state: "draft", reason };
  }
  return {
    state: "ready",
    reason: "A review is required, so the pull request is ready for review.",
  };
}

/**
 * Why the loop is telling a human something. Each kind is a stop that needs a
 * person, except the informational `budget-warning`, `limit-warning` and `merged`.
 */
export type NoticeKind =
  | "gate-blocked"
  | "review-unusable"
  | "fix-failed"
  | "fix-rejected"
  | "conflict-unresolved"
  | "external-review-stalled"
  | "budget-warning"
  | "budget-exhausted"
  | "limit-warning"
  | "limit-reached"
  | "limit-parked"
  | "runner-unavailable"
  | "config-invalid"
  | "job-failed"
  | "wait-expired"
  | "merged";

/**
 * One message to the humans on a pull request. A stop posts exactly one: the
 * effect store keys it by `(kind, reason, head)`, so a repeated job cannot
 * post it again and a new head can.
 */
export interface Notice {
  readonly kind: NoticeKind;
  readonly threadKey: string;
  /** The head the notice is about; part of the idempotency key. */
  readonly head: string;
  /** Stable lowercase code; part of the idempotency key. */
  readonly reason: string;
  /** What stopped. */
  readonly what: string;
  /** Why it stopped. */
  readonly why: string;
  /** What a human can do about it. Never empty for a stop. */
  readonly actions: readonly string[];
}

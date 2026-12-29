/**
 * Why the loop is telling a human something. Each kind is a stop that needs a
 * person, except the informational `budget-warning`, `limit-warning`,
 * `merged` and `resumed` (a stop that was announced no longer holds), and
 * `runner-paused` and `approval-needed`, after which the pull request waits
 * and goes on by itself.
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
  | "runner-paused"
  | "approval-needed"
  | "config-invalid"
  | "job-failed"
  | "wait-expired"
  | "work-lost"
  | "merged"
  | "resumed"
  | "step-waiting";

/**
 * One message to the humans on a pull request. A stop posts exactly one: the
 * effect store keys it by `(kind, reason, head)`, for a failed job also by the
 * step that failed, so a repeated job cannot post it again and a new head can.
 * A no-change notice also keys by the findings its text names, so a later one
 * at the same head that names a different set is posted too.
 */
export interface Notice {
  readonly kind: NoticeKind;
  readonly threadKey: string;
  /** The head the notice is about; part of the idempotency key. */
  readonly head: string;
  /** Stable lowercase code; part of the idempotency key. */
  readonly reason: string;
  /**
   * The step that stopped, as a job kind; part of the idempotency key. Set only
   * where several steps can stop for one reason at one head (`STEP_NOTICES`).
   */
  readonly step?: string;
  /** What stopped. */
  readonly what: string;
  /** Why it stopped. */
  readonly why: string;
  /** What a human can do about it. Never empty for a stop. */
  readonly actions: readonly string[];
  /**
   * Extra part of the idempotency key. Set for a no-change notice, from the
   * finding keys its text names in full. The same set is the same key.
   */
  readonly distinguish?: string;
  /**
   * Findings the text names in full. A finding only counted in "and N more"
   * is absent. The notice handler stores these when the comment is posted.
   */
  readonly named?: readonly {
    readonly key: string;
    readonly print: {
      readonly source: "internal" | "external";
      readonly path: string | null;
      readonly line: number | null;
      readonly titleHash: string;
    };
  }[];
  /** The decision-cut epoch in force when the notice was built. Absent is zero. */
  readonly epoch?: number;
}

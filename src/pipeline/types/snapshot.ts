import type { BudgetStatus, VerdictRecord } from "../../core/types.js";
import type {
  ApprovalSummary,
  CheckRun,
  Mergeability,
  PrRef,
  PullRequest,
  ReviewThread,
} from "../../forge/types.js";
import type { ChainVerdict, PrActivity } from "../../reviewers/types.js";

/**
 * A value read at the point of use, or the reason it could not be read.
 * There is no default: code that needs the value must say what an unreadable
 * one means, so "could not read" is never silently treated as "absent".
 */
export type Readable<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly why: "unreadable" | "rate-limited"; readonly detail?: string };

/** Wraps a value that was read. */
export function readable<T>(value: T): Readable<T> {
  return { ok: true, value };
}

/** Marks a read that failed. */
export function unreadable(
  why: "unreadable" | "rate-limited" = "unreadable",
  detail?: string,
): Readable<never> {
  return detail === undefined ? { ok: false, why } : { ok: false, why, detail };
}

/** Whether a human has opted this pull request in, under the configured consent policy. */
export interface ConsentState {
  /** True only when the opt-in was positively observed. */
  readonly granted: boolean;
  /** True only when the author is on the trusted-author allowlist. Checked before any other read. */
  readonly authorTrusted: boolean;
}

/**
 * Whether the pull request body may be read as instruction. It may only when
 * its last editor is a trusted author; otherwise the whole body is data.
 */
export interface BodyTrust {
  readonly trusted: boolean;
  /** The last editor's login, or null when the forge does not report one. */
  readonly lastEditor: string | null;
  /** `Spec:` lines taken from a trusted body. Empty when the body is not trusted. */
  readonly specLines: readonly string[];
  /** Reasons from hold markers in the body. A hold blocks merging whatever else is true. */
  readonly holds: readonly string[];
  /** Evidence the body requires before merging. */
  readonly requiredEvidence: readonly string[];
}

/**
 * Every fact a gate decision uses, read fresh immediately before the
 * decision. A snapshot is never cached across jobs and never reconstructed
 * from a webhook payload. Each field carries its own readability.
 */
export interface PrSnapshot {
  readonly ref: PrRef;
  readonly threadKey: string;
  /** When the reads were made. A snapshot is only valid for a decision made right after. */
  readonly takenAt: Date;
  readonly pr: Readable<PullRequest>;
  readonly labels: Readable<readonly string[]>;
  readonly consent: Readable<ConsentState>;
  readonly bodyTrust: Readable<BodyTrust>;
  readonly approval: Readable<ApprovalSummary>;
  readonly mergeability: Readable<Mergeability>;
  /** Checks at the pull request's head. */
  readonly checks: Readable<readonly CheckRun[]>;
  readonly threads: Readable<readonly ReviewThread[]>;
  readonly activity: Readable<PrActivity>;
  /** Stored internal-review verdict for the current head, or null when there is none for this head. */
  readonly internalVerdict: Readable<VerdictRecord | null>;
  /** The external reviewer chain's answer for the current head; null when no chain is configured. */
  readonly externalVerdict: Readable<ChainVerdict | null>;
  /** Budgets that apply to this thread. */
  readonly budgets: Readable<readonly BudgetStatus[]>;
}

/** The names of the snapshot fields a predicate can declare as inputs. */
export type SnapshotField = Exclude<keyof PrSnapshot, "ref" | "threadKey" | "takenAt">;

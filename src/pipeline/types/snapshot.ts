import type { ChangeRequests } from "../gate/changeRequests.js";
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
  | { readonly ok: false; readonly why: "unreadable"; readonly detail?: string }
  | {
      readonly ok: false;
      /**
       * "Not now", which is different from "cannot": the read will work again
       * after `retryAt`. For the decision at hand it still counts as
       * unreadable (consent, holds and threads fail closed), but the job is
       * re-queued past `retryAt` instead of posting a notice or giving up.
       */
      readonly why: "rate-limited";
      /** When the forge said to come back. Absent: it did not say; back off. */
      readonly retryAt?: Date;
      readonly detail?: string;
    };

/** Why a value could not be read. It fits every {@link Readable}. */
export type Unread = Extract<Readable<never>, { ok: false }>;

/** Wraps a value that was read. */
export function readable<T>(value: T): Readable<T> {
  return { ok: true, value };
}

/** Marks a read that failed. Prefer {@link rateLimited} for a rate limit, so the reset time is kept. */
export function unreadable(
  why: "unreadable" | "rate-limited" = "unreadable",
  detail?: string,
): Unread {
  return detail === undefined ? { ok: false, why } : { ok: false, why, detail };
}

/** Marks a read that was refused by a rate limit, keeping when to come back. */
export function rateLimited(retryAt?: Date, detail?: string): Unread {
  return {
    ok: false,
    why: "rate-limited",
    ...(retryAt === undefined ? {} : { retryAt }),
    ...(detail === undefined ? {} : { detail }),
  };
}

/**
 * The earliest time worth retrying a set of reads: the latest `retryAt` among
 * the rate-limited ones, or null when none is rate-limited with a stated time.
 */
export function retryAtOf(reads: readonly Readable<unknown>[]): Date | null {
  let latest: Date | null = null;
  for (const read of reads) {
    if (read.ok || read.why !== "rate-limited" || read.retryAt === undefined) continue;
    if (latest === null || read.retryAt.getTime() > latest.getTime()) latest = read.retryAt;
  }
  return latest;
}

/** Whether Hail may act on this pull request, under the configured consent policy. */
export interface ConsentState {
  /** True only when the opt-in was positively observed. */
  readonly granted: boolean;
  /** True when Hail may work for this author: a trusted person, or a listed bot. */
  readonly authorTrusted: boolean;
  /** The author is a listed bot. Their text and the checkout's own configuration stay untrusted. */
  readonly listedBot?: true;
  /** Why a listed bot's pull request is not opted in, when a person needs that sentence. */
  readonly note?: string;
}

/** Why the `Spec:` lines of a body are not used. */
export type SpecIgnoredReason =
  | "last-editor-unknown"
  | "last-editor-not-trusted"
  | "edited-by-hail"
  /** The history does not show who brought the line in. */
  | "history-incomplete"
  /** Somebody else brought the line in, and a trusted person edited the description after that. */
  | "line-not-trusted";

/** `Spec:` lines a body holds that were not used, so that Hail can say so. */
export interface IgnoredSpecLines {
  readonly count: number;
  readonly reason: SpecIgnoredReason;
}

/**
 * Whether the pull request body may be read as instruction. It may only when
 * its last editor is a trusted author; otherwise the whole body is data.
 */
export interface BodyTrust {
  readonly trusted: boolean;
  /** The last editor's login, or null when the forge does not report one. */
  readonly lastEditor: string | null;
  /** `Spec:` lines that a trusted account brought into a trusted body. Empty when the body is not trusted. */
  readonly specLines: readonly string[];
  /** Set when the body holds `Spec:` lines that do not count: all of them, or those somebody else brought in. */
  readonly ignoredSpecLines?: IgnoredSpecLines;
  /** Reasons from hold markers in the body. A hold blocks merging whatever else is true. */
  readonly holds: readonly string[];
  /** Host-written: where the holds stand and how to lift each. */
  readonly holdPlaces?: readonly string[];
  /** Evidence the body requires before merging. */
  readonly requiredEvidence: readonly string[];
}

/** Whether an account that approved the head may approve a merge, as the host read its role. */
export interface ApproverRole {
  /** The stable account id. Never a login. */
  readonly accountId: string;
  /** `unread`: a source of roles could not be read, and none that was read allows it. Never an approval. */
  readonly mayApprove: "yes" | "no" | "unread";
  /** What kept a source from being read may pass by itself: a rate limit or a fault of the code host. */
  readonly mayPass?: true;
}

/** Approvals that were given before the pull request was pointed at another base branch. */
export interface VoidedApprovals {
  /** The branch it pointed at before. */
  readonly from: string;
  readonly to: string;
  /** Whether the change is on record. Until then the thread is about to start over, so nothing is told yet. */
  readonly noted: boolean;
  /** When Hail saw the change. Tells one change from the next. */
  readonly at: string;
  /** All approvals as the code host gave them. */
  readonly before: ApprovalSummary;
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
  /** Without the approvals a change of the base branch voided; those are in {@link voided}. */
  readonly approval: Readable<ApprovalSummary>;
  /** Set when the base branch changed after somebody approved. */
  readonly voided?: VoidedApprovals | undefined;
  /** The reviews by people that request changes and still stand. */
  readonly changeRequests: Readable<ChangeRequests>;
  /**
   * The roles behind the approvals of the head. An approver who is missing here
   * counts as unread. Unreadable when no rule of the repository asks for one.
   */
  readonly approverRoles: Readable<readonly ApproverRole[]>;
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
export type SnapshotField = Exclude<keyof PrSnapshot, "ref" | "threadKey" | "takenAt" | "voided">;

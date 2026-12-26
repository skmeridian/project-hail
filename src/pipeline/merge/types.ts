import type { JobKind } from "../../core/types.js";
import type { TransientRead } from "../checks/types.js";
import type { GateResult, Notice, Readable as PlainReadable, StopKind } from "../types.js";

/**
 * A merge fact as read: a value, or why it could not be read. `transient`
 * (a timeout, a dropped connection, a server error) is told apart from
 * `unreadable` because the reaction differs: a transient failure is retried,
 * a lasting one stops with a notice.
 */
type Readable<T> = PlainReadable<T> | TransientRead;
export type { Readable as MergeRead };

/**
 * How a pull request gets merged once every condition holds.
 *
 * - `direct`: the host calls the forge's merge with the expected head.
 * - `auto-merge`: the host arms the forge's own auto-merge.
 * - `queue`: the host adds the pull request to the forge's merge queue.
 * - `manual`: the host only marks the pull request ready; a person merges.
 * - `dry-run`: nothing is written; the plan is logged.
 */
export type MergeMode = "direct" | "auto-merge" | "queue" | "manual" | "dry-run";

/** How the merge is recorded on the base branch. */
export type MergeStrategy = "squash" | "merge" | "rebase" | "fast-forward";

/** What to do when the head lacks commits from its base. */
export type SyncPolicy = "merge-base" | "require-human" | "never";

/** A weekly period in which merging is allowed. */
export interface MergeWindow {
  /** Days of the week the window starts on; 0 is Sunday. */
  readonly days: readonly number[];
  /** Local start time, `HH:MM`. */
  readonly start: string;
  /** Local end time, `HH:MM`. An end at or before the start means the window runs past midnight. */
  readonly end: string;
  /** Minutes east of UTC for `start` and `end`. A fixed offset: no time-zone database is consulted. */
  readonly utcOffsetMinutes: number;
}

/** A period in which nothing merges. `label` is operator-written configuration, not pull request text. */
export interface MergeFreeze {
  readonly from: Date;
  readonly to: Date;
  readonly label: string;
}

/** Merge policy for one repository. Durations are milliseconds. */
export interface MergeConfig {
  readonly mode: MergeMode;
  readonly strategy: MergeStrategy;
  /** Delete the head branch after the merge, where that is safe. */
  readonly deleteBranch: boolean;
  /** Names or globs of branches that are never deleted, and that Hail never pushes to. */
  readonly protectedBranches: readonly string[];
  /** Branches Hail merges into besides the default branch, by exact name; never deleted either. */
  readonly baseBranches: readonly string[];
  /** Commit title template; see `renderCommitMessage` for the placeholders. */
  readonly titleTemplate: string;
  /** Commit body template. */
  readonly bodyTemplate: string;
  /** Trailer lines (`Key: value`) appended to the commit body. Operator-written configuration. */
  readonly trailers: readonly string[];
  readonly sync: {
    readonly policy: SyncPolicy;
    /** The head must contain the base's latest commit before merging. */
    readonly requireUpToDate: boolean;
  };
  /** When non-empty, merging is allowed only inside one of these. */
  readonly windows: readonly MergeWindow[];
  readonly freezes: readonly MergeFreeze[];
  /** How long "mergeability unknown" is waited on quietly before a person is told. */
  readonly mergeabilityWaitMs: number;
  /** How long a merge-queue entry may sit before a person is told. */
  readonly queueStuckAfterMs: number;
  /**
   * How long a head may be parked waiting for its checks before a person is
   * told. Measured from when the head was first seen, so re-evaluating the
   * same head never extends it.
   */
  readonly checksWaitMs: number;
  /** The same bound for a parked wait on the external reviewers. */
  readonly externalWaitMs: number;
  /**
   * Whether the external review stage is `required` (`reviewStagesOf`, the
   * one source for stage requirements; never the length of a reviewer list).
   * This comes from configuration and nowhere else: when true, the merge
   * needs an external approval of the expected head, and "no answer on
   * record" is not a pass.
   */
  readonly externalReviewRequired: boolean;
  /**
   * `merge.allow_unreviewed`: with no review stage `required`, Hail may still
   * merge by itself. Default false; without it such a merge is refused.
   */
  readonly allowUnreviewed?: boolean;
  /** The configured word of the retry command, for the advice in a notice. */
  readonly retryTag: string;
}

/** What the forge and the repository allow. */
export interface MergeCapabilities {
  /** Strategies the repository accepts. */
  readonly strategies: readonly MergeStrategy[];
  readonly autoMerge: boolean;
  readonly mergeQueue: boolean;
  /** Whether the forge enforces the expected head itself or the adapter emulates it. */
  readonly headGuard: "native" | "emulated";
}

/** The pull request facts a merge plan needs. */
export interface MergePrFacts {
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly headSha: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headIsFork: boolean;
  /** The forge's auto-merge is already armed. */
  readonly autoMergeArmed?: boolean;
  /** The pull request is already in the merge queue. */
  readonly inQueue?: boolean;
}

/**
 * The gate's answer to "may this pull request merge at `expectedHead`".
 *
 * Invariant: only `readEligibility` makes one that counts. The merge checks
 * that the object it is given is one that function returned, so an answer
 * assembled by a caller, however well-formed, merges nothing.
 */
export interface Eligibility {
  readonly expectedHead: string;
  readonly result: GateResult;
}

/** A recorded merge-queue failure. It is bound to the head it happened at. */
export interface QueueFailure {
  readonly head: string;
  /** Stable lowercase code. */
  readonly reason: string;
}

/** What the code host says about who else uses the head branch of a pull request. */
export interface HeadBranchUse {
  /** It is the repository's default branch. */
  readonly isDefault: boolean;
  /** Other open pull requests that want to merge into it. */
  readonly openInto: number;
  /** Other open pull requests that come from it: to another base, for example. Deleting it ends them. */
  readonly openFrom: number;
}

/**
 * Every fact the merge decision uses, read fresh immediately before the
 * decision. Each one carries its own readability; none has a default.
 */
export interface MergeFacts {
  readonly threadKey: string;
  /** The head the gate passed on. The merge is for this commit and no other. */
  readonly expectedHead: string;
  /**
   * The gate's answer on a snapshot read immediately before this decision.
   * The merge module never evaluates eligibility itself, and accepts only an
   * answer made by `readEligibility`.
   */
  readonly eligibility: Eligibility;
  /** The operator's global stop. */
  readonly killSwitch: Readable<boolean>;
  readonly pr: Readable<MergePrFacts>;
  /** When the current head was first seen; the age of "mergeability unknown" is measured from it. */
  readonly headSince: Date | null;
  /** The last recorded merge-queue failure for this thread, if any. Read only in queue mode. */
  readonly queueFailure: Readable<QueueFailure | null>;
  /** Who else uses the head branch. It decides only whether the branch may go after the merge. */
  readonly branchUse: Readable<HeadBranchUse>;
  /** The pull request title, and whether its last editor is trusted. */
  readonly title: Readable<{ readonly text: string; readonly trusted: boolean }>;
}

/**
 * A merge that will not happen now. `stop` says what the loop does instead.
 *
 * Invariants: `refuse` always carries a notice telling a person what to do;
 * `skip` never does (there is nothing to say, or no consent to say it);
 * `route` names the job that takes over; a `park` is never silent for ever:
 * it either carries a notice posted now, or an `expiresAt` together with the
 * `onExpiry` notice posted when the awaited event has not come by then.
 */
export interface MergeRefusal {
  readonly kind: "refusal";
  /** The precondition that decided. */
  readonly predicate: string;
  /** Stable lowercase code. A notice is posted once per (reason, head). */
  readonly reason: string;
  readonly stop: StopKind;
  readonly routeTo?: JobKind;
  /** For `wait`: when to look again. */
  readonly retryAt?: Date;
  readonly notice: Notice | null;
  /** For a `park` with no notice now: when the wait ends by itself. Stored as the wait's expiry. */
  readonly expiresAt?: Date;
  /** The notice posted at `expiresAt`. Present exactly when `expiresAt` is. */
  readonly onExpiry?: Notice;
}

/**
 * What the configured rules say about the head branch, once it is merged. A
 * forecast, made while the pull request is open: it never permits a deletion.
 */
export interface BranchForecast {
  readonly wouldDelete: boolean;
  /** Stable lowercase code. */
  readonly reason: string;
}

/** Whether the head branch of a merged pull request is deleted now, and the rule that decided. */
export interface BranchDeletion {
  readonly delete: boolean;
  /** Stable lowercase code. */
  readonly reason: string;
}

/** A merge the host may carry out. It is valid for `expectedHead` only. */
export interface MergePlan {
  readonly kind: "plan";
  readonly mode: MergeMode;
  /** null in `manual` mode: the person who merges chooses. */
  readonly strategy: MergeStrategy | null;
  readonly expectedHead: string;
  /** The branch the gate judged this merge into. */
  readonly baseBranch: string;
  /** Idempotency key for the effect store: one merge per thread and head. */
  readonly effectKey: string;
  /** null when the strategy writes no new commit message (`rebase`, `fast-forward`) or the mode is `manual`. */
  readonly commitTitle: string | null;
  readonly commitBody: string | null;
  readonly deleteBranch: BranchForecast;
  readonly headGuard: "native" | "emulated";
}

/** The outcome of planning a merge. */
export type MergeDecision = MergePlan | MergeRefusal;

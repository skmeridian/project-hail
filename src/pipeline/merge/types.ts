import type { JobKind } from "../../core/types.js";
import type { ChecksVerdict } from "../checks/types.js";
import type { Notice, Readable, StopKind } from "../types.js";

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
  /** Names or globs of branches that are never deleted. */
  readonly protectedBranches: readonly string[];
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

/** The pull request facts a merge decision needs. */
export interface MergePrFacts {
  readonly number: number;
  readonly state: "open" | "closed" | "merged";
  readonly draft: boolean;
  readonly headSha: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly headIsFork: boolean;
  /** The forge's auto-merge is already armed. */
  readonly autoMergeArmed?: boolean;
  /** The pull request is already in the merge queue. */
  readonly inQueue?: boolean;
}

/** The external reviewer chain's answer, in the shape the reviewer contract uses. */
export type ExternalFacts =
  | { readonly kind: "approved"; readonly at: string }
  | { readonly kind: "changes"; readonly at: string }
  | { readonly kind: "waiting" }
  | { readonly kind: "stalled" };

/** A recorded merge-queue failure. It is bound to the head it happened at. */
export interface QueueFailure {
  readonly head: string;
  /** Stable lowercase code. */
  readonly reason: string;
}

/**
 * Every fact the merge decision uses, read fresh immediately before the
 * decision. Each one carries its own readability; none has a default.
 */
export interface MergeFacts {
  readonly threadKey: string;
  /** The head the gate passed on. The merge is for this commit and no other. */
  readonly expectedHead: string;
  readonly consent: Readable<{ readonly granted: boolean; readonly authorTrusted: boolean }>;
  /** The operator's global stop. */
  readonly killSwitch: Readable<boolean>;
  readonly pr: Readable<MergePrFacts>;
  /** Reasons of hold markers in a trusted body. */
  readonly holds: Readable<readonly string[]>;
  /** The stored internal-review verdict; null when none is recorded. */
  readonly review: Readable<{
    readonly verdict: "pass" | "changes";
    readonly headSha: string;
  } | null>;
  /** null when no external reviewer chain is configured. */
  readonly external: Readable<ExternalFacts | null>;
  readonly unresolvedThreads: Readable<number>;
  readonly checks: ChecksVerdict;
  /** The security gate's result and the head it was computed for. */
  readonly security: Readable<{
    readonly headSha: string;
    readonly secretsClean: boolean;
    readonly vulnsWithinPolicy: boolean;
  }>;
  readonly mergeability: Readable<{
    readonly conflicts: "none" | "conflicting" | "unknown";
    readonly behindBase?: boolean;
  }>;
  /** When the current head was first seen; the age of "mergeability unknown" is measured from it. */
  readonly headSince: Date | null;
  readonly budget: Readable<{ readonly stopped: boolean }>;
  /** The last recorded merge-queue failure for this thread, if any. Read only in queue mode. */
  readonly queueFailure: Readable<QueueFailure | null>;
  /** How many other open pull requests use the head branch as their base. */
  readonly openPrsTargetingHead: Readable<number>;
  /** The pull request title, and whether its last editor is trusted. */
  readonly title: Readable<{ readonly text: string; readonly trusted: boolean }>;
}

/**
 * A merge that will not happen now. `stop` says what the loop does instead.
 *
 * Invariants: `refuse` always carries a notice telling a person what to do;
 * `skip` never does (there is nothing to say, or no consent to say it);
 * `route` names the job that takes over.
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
}

/** Whether the head branch is deleted after the merge, and the rule that decided. */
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
  /** Idempotency key for the effect store: one merge per thread and head. */
  readonly effectKey: string;
  /** null when the strategy writes no new commit message (`rebase`, `fast-forward`) or the mode is `manual`. */
  readonly commitTitle: string | null;
  readonly commitBody: string | null;
  readonly deleteBranch: BranchDeletion;
  readonly headGuard: "native" | "emulated";
}

/** The outcome of planning a merge. */
export type MergeDecision = MergePlan | MergeRefusal;

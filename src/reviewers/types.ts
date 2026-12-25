import type {
  Actor,
  CheckRun,
  Comment,
  ForgeIdentity,
  PrRef,
  Review,
  ReviewThread,
  Sha,
} from "../forge/types.js";

/**
 * Everything the host has read about a pull request, handed to reviewers as
 * data. A reviewer never calls the code host to form a verdict: it judges
 * this snapshot, which keeps `verdictAt` and `isSilent` pure and testable.
 */
export interface PrActivity {
  readonly head: Sha;
  /** When the current head was pushed, if known. Needed only for time-bound approval. */
  readonly headPushedAt?: string;
  readonly comments: readonly Comment[];
  readonly reviews: readonly Review[];
  readonly threads: readonly ReviewThread[];
  /** Checks at `head`. */
  readonly checks: readonly CheckRun[];
  readonly requestedReviewers: readonly Actor[];
  /**
   * Results the host recorded for `agent` reviewers (reviews run by a second
   * local agent, which posts nothing itself). Absent: none recorded.
   */
  readonly agentReviews?: readonly AgentReviewRecord[];
}

/**
 * The stored result of one review run by a local agent on behalf of an
 * `agent` reviewer. The host writes it from the run's validated result block;
 * a run that produced no valid block is recorded as `declined`, never as a pass.
 */
export interface AgentReviewRecord {
  readonly reviewerId: string;
  /** The commit the agent was given. */
  readonly head: Sha;
  /** ISO-8601 time the result was recorded. */
  readonly at: string;
  readonly id: string;
  readonly result:
    | { readonly kind: "approved" }
    | { readonly kind: "changes"; readonly findings: readonly FindingRef[] }
    | { readonly kind: "declined"; readonly reason: string; readonly retryable: boolean };
}

/** A pointer to something a reviewer raised, for the fixer to answer. */
export interface FindingRef {
  readonly source: "thread" | "comment" | "review" | "check";
  readonly id: string;
  readonly path?: string;
  readonly line?: number;
  /** Untrusted text. Quoted as data wherever it enters a prompt. */
  readonly body: string;
}

/**
 * What one external reviewer says about one head.
 *
 * - `approved`: an all-clear for the commit `at`. `binding` records how the
 *   commit was established: `commit` (the reviewer named it) or `time` (the
 *   approval came after the head was pushed; only when explicitly configured).
 * - `changes`: findings at `at`.
 * - `declined`: the reviewer answered but no review happened. Not a verdict.
 * - `pending`: acknowledged and still working.
 * - `none`: nothing since the summon.
 *
 * A verdict for another commit is not a verdict for this one.
 */
export type ExternalVerdict =
  | {
      readonly kind: "approved";
      readonly at: Sha;
      readonly evidenceId: string;
      readonly binding: "commit" | "time";
    }
  | { readonly kind: "changes"; readonly at: Sha; readonly findings: readonly FindingRef[] }
  | { readonly kind: "declined"; readonly reason: string; readonly retryable: boolean }
  | { readonly kind: "pending" }
  | { readonly kind: "none" };

/** Proof that a review of `head` was requested. Stored by the host; one per `(head, attempt)`. */
export interface SummonReceipt {
  readonly head: Sha;
  /** 1-based attempt number for this head. */
  readonly attempt: number;
  /** ISO-8601 time of the request. */
  readonly at: string;
}

/**
 * What a reviewer may do to ask for a review. The host supplies these narrow
 * actions (already idempotent and passed through the outbound guard); the
 * reviewer gets no general code-host access.
 */
export interface SummonContext {
  readonly pr: PrRef;
  readonly head: Sha;
  readonly attempt: number;
  readonly now: Date;
  /** Posts a conversation comment. */
  postComment(body: string, options?: { as?: ForgeIdentity }): Promise<void>;
  /** Requests review from accounts. Rejects with `HostError("unsupported")` where the forge cannot. */
  requestReview(logins: readonly string[]): Promise<void>;
}

/** Per-reviewer limits. */
export interface ReviewerPolicy {
  /** Requests allowed per head before the host stops and posts one notice. */
  readonly maxSummonsPerHead: number;
  /** Minutes without any answer before the reviewer counts as silent. 0: never. */
  readonly silenceMinutes: number;
  /** Which identity posts the summon. */
  readonly summonIdentity: ForgeIdentity;
  /** True: the reviewer reviews every push by itself; `summon` does nothing and silence starts at the push. */
  readonly autoReviewsOnPush: boolean;
  /**
   * True: an approval that names no commit is accepted when it came after
   * the head was pushed. Weaker than commit binding, so it is opt-in.
   */
  readonly allowTimeBoundApproval: boolean;
}

/**
 * One external reviewer: a hosted review product, a human approval rule, a
 * required status check or a second agent. It supplies identity, summon and
 * parsing; the host keeps attempts, budgets, the silence sweep and routing.
 */
export interface ExternalReviewer {
  readonly id: string;
  readonly policy: ReviewerPolicy;
  /** True when activity by this account belongs to this reviewer. Compared case-insensitively. */
  isMine(actor: Actor): boolean;
  /** Asks for a review of `context.head`. Idempotent per `(head, attempt)`. */
  summon(context: SummonContext): Promise<SummonReceipt>;
  /** Pure. The verdict for `head`, considering only activity after `since` when given. */
  verdictAt(activity: PrActivity, head: Sha, since: SummonReceipt | null): ExternalVerdict;
  /** Pure. True when the reviewer has not answered within its silence window. */
  isSilent(activity: PrActivity, receipt: SummonReceipt, now: Date): boolean;
}

/**
 * How several reviewers combine. `all`: every one must approve. `any`: one
 * approval is enough. `quorum`: at least `quorum` must approve. In every mode
 * a `changes` verdict at head from any member blocks approval.
 *
 * `quorum` is a whole number from 1 to the number of reviewers, inclusive.
 * The type cannot say so; `checkReviewerChain` enforces it when configuration
 * is loaded and again at evaluation, where an invalid chain is `stalled` and
 * never approves.
 */
export type ReviewerChain =
  | { readonly mode: "all" | "any"; readonly reviewers: readonly string[] }
  | { readonly mode: "quorum"; readonly quorum: number; readonly reviewers: readonly string[] };

/**
 * The chain's combined answer for one head.
 *
 * - `approved`: the chain's rule is met at `at`.
 * - `changes`: at least one reviewer raised findings at `at`.
 * - `waiting`: still short of the rule; `on` lists reviewers yet to answer.
 * - `stalled`: the rule can no longer be met without action (declines, exhausted summons).
 */
export type ChainVerdict =
  | { readonly kind: "approved"; readonly at: Sha; readonly by: readonly string[] }
  | { readonly kind: "changes"; readonly at: Sha; readonly findings: readonly FindingRef[] }
  | { readonly kind: "waiting"; readonly on: readonly string[] }
  | { readonly kind: "stalled"; readonly reason: string };

/** Looks up reviewers by id. */
export interface ReviewerRegistry {
  get(id: string): ExternalReviewer | undefined;
  ids(): readonly string[];
}

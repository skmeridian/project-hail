import type {
  Actor,
  CheckRun,
  Comment,
  EditState,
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
  /**
   * Submitted reviews. The edit state and the body come from one read of the
   * code host; without an edit state nobody can tell whose words the body is.
   */
  readonly reviews: readonly (Review & EditState)[];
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
  /** The runner (configured runner id) that performed this review. */
  readonly runner: string;
  /** Whose turn in the rotation it used, when that runner stood in for another. Kept for the host. */
  readonly turnOf?: string;
  /** Who wrote the commits under review, as the host established it. */
  readonly author: ReviewedAuthor;
  readonly result:
    | { readonly kind: "approved" }
    | { readonly kind: "changes"; readonly findings: readonly FindingRef[] }
    | { readonly kind: "declined"; readonly reason: string; readonly retryable: boolean }
    /** The host could not run the review as configured (for example: no independent runner). Never a pass. */
    | { readonly kind: "unavailable"; readonly reason: string };
}

/**
 * Who wrote the head commit an agent reviewer was given.
 *
 * - `runner`: Hail pushed the head, and this runner's fixer run wrote it.
 * - `not-hail`: the host looked at every commit under review and none is by an
 *   agent of Hail's. It does not say who wrote them, and no text may turn it
 *   into "a person": an agent somebody ran by hand looks the same.
 * - `unknown`: the host could not establish either. Under `different-runner`
 *   that is not independence: the verdict is `unavailable`.
 *
 * There is deliberately no "nothing recorded means nobody of ours": the host
 * states `not-hail` explicitly or the answer is `unknown`.
 */
export type ReviewedAuthor =
  | { readonly kind: "runner"; readonly runner: string }
  | { readonly kind: "not-hail" }
  | { readonly kind: "unknown" };

/** Whether an agent reviewer may be the same runner that wrote the change it reviews. */
export type IndependencePolicy = "allow" | "different-runner";

/**
 * How an agent reviewer's independence was established, kept with the verdict
 * so a later reader can see which runner reviewed whose work under which rule.
 */
export interface IndependenceRecord {
  readonly policy: IndependencePolicy;
  readonly reviewerRunner: string;
  readonly author: ReviewedAuthor;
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
 * - `unavailable`: the review cannot be had as configured (an agent reviewer
 *   with no independent runner). Never a pass, and asking again does not help.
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
      /** Set by `agent` reviewers: the independence rule and both runners. */
      readonly independence?: IndependenceRecord;
    }
  | {
      readonly kind: "changes";
      readonly at: Sha;
      readonly findings: readonly FindingRef[];
      /** Set by `agent` reviewers: the independence rule and both runners. */
      readonly independence?: IndependenceRecord;
    }
  | { readonly kind: "declined"; readonly reason: string; readonly retryable: boolean }
  | {
      readonly kind: "unavailable";
      readonly reason: string;
      readonly independence?: IndependenceRecord;
    }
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
  /** Namespace of the hidden markers this installation writes (default `hail`). */
  readonly markerNamespace: string;
  /** Posts a conversation comment and returns the forge's id of the comment it created. */
  postComment(body: string, options?: { as?: ForgeIdentity }): Promise<PostedComment>;
  /**
   * The host's durable record of this one summon (this reviewer, head and
   * attempt), kept in the effect store. Used by reviewers whose summon
   * comment must carry no marker: the stored comment id is then what
   * identifies the summon.
   */
  readonly summonRecord: SummonRecord;
  /**
   * The pull request's conversation comments written by Hail's own identities
   * (bot and operator, recognised by stable account id), read from the forge
   * now. A reviewer reads its summon marker back from these before posting, so
   * a post whose outcome was never learned is not repeated. Comments by anyone
   * else are left out by the host: a marker copied by another account proves nothing.
   */
  listOwnComments(): Promise<readonly Comment[]>;
  /** Requests review from accounts. Rejects with `HostError("unsupported")` where the forge cannot. */
  requestReview(logins: readonly string[]): Promise<void>;
}

/** A comment the host just posted. */
export interface PostedComment {
  /** The forge's id of the new comment. */
  readonly id: string;
}

/**
 * What the host has stored about one summon.
 *
 * - `attempted`: a post was started at `since` and its outcome was never
 *   learned (the id was not stored). Do not post again blind. `absentSince`
 *   is when a read-back first failed to find the comment; one such read is
 *   not proof that the post never arrived, because a forge's comment list
 *   can lag behind a post it accepted.
 * - `posted`: the summon is the comment `commentId`.
 *
 * `taken` lists the comment ids stored for OTHER summons on the same pull
 * request, so one comment is never counted as two summons.
 */
export type SummonRecordState =
  | {
      readonly state: "attempted";
      readonly since: string;
      readonly taken: readonly string[];
      readonly absentSince?: string;
    }
  | { readonly state: "posted"; readonly commentId: string };

/**
 * Durable record of one summon, implemented by the host over the effect
 * store and keyed by `(thread, reviewer, head, attempt)`.
 *
 * Invariant: `begin` is written before the post and `confirm` after it, so
 * at every moment the store says either "nothing was sent", "a post may have
 * been sent" or "this comment is the summon". A reviewer never posts on
 * "may have been sent" without first looking for the comment, and posts
 * again only after two read-backs, spaced apart, both failed to find it.
 */
export interface SummonRecord {
  /** The stored state, or null when no post was ever started. */
  read(): Promise<SummonRecordState | null>;
  /** Records that a post is about to be sent. Idempotent: the earliest `at` is kept. */
  begin(at: Date): Promise<void>;
  /**
   * Records, on an `attempted` summon, that a read-back at `at` did not find
   * the comment. Idempotent: the earliest `at` is kept. `null` forgets it,
   * which is done right before posting again, so the new post gets the same
   * two spaced read-backs before anyone concludes that it too was lost.
   */
  noteAbsent(at: Date | null): Promise<void>;
  /** Records the comment that is this summon. Idempotent. */
  confirm(commentId: string): Promise<void>;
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
  /** True when activity by this account belongs to this reviewer. Decided by stable account id and account kind, never by login. */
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

import type { JsonObject } from "./json.js";

/**
 * A verdict the host accepted and stored. Pull request state is host-owned:
 * this row, not a comment, says "this source judged this commit".
 */
export interface VerdictRecord {
  readonly threadKey: string;
  /** The commit the verdict applies to. It says nothing about any other commit. */
  readonly headSha: string;
  /** `internal` for the internal reviewer, otherwise an external reviewer id. */
  readonly source: string;
  readonly verdict: "pass" | "changes";
  /** The thread's cycle when the verdict was recorded. */
  readonly cycle: number;
  readonly recordedAt: Date;
  /**
   * Structured findings or evidence, already validated by the pipeline.
   * `base` in it is what the review was made on: the base branch, a hash of
   * the diff and the branch's newest commit. An internal review without it
   * counts for nothing (ADR 0014).
   */
  readonly detail: JsonObject;
  /**
   * Position in the thread's append-only verdict log, assigned by the store;
   * grows by one per record. Counted per thread (and apart in shadow mode),
   * so it orders records of one thread and says nothing across threads.
   */
  readonly seq?: number;
  /**
   * Set when this verdict was not produced by a review of `headSha` but
   * carried forward from an earlier head across a provably clean base merge.
   * It names the head the review actually read.
   */
  readonly carriedFrom?: string;
  /**
   * The head an external reviewer last cleared, on which a carry chain is
   * anchored. A carry may only start from an anchor, never from another carry
   * alone.
   */
  readonly anchorHead?: string;
  /** Who judged: runner id, model and effort actually used. A pass is only as good as what produced it. */
  readonly runner?: string;
  readonly model?: string;
  readonly effort?: string;
  /** Version or hash of the prompt template in force. */
  readonly promptVersion?: string;
  /** The trusted `Spec:` lines in force when the verdict was made. */
  readonly specLines?: readonly string[];
  /** What the reviewer actually read. A pass with truncated context and no reads is not a pass. */
  readonly coverage?: ReviewCoverage;
}

/** How much of the change a review read. */
export interface ReviewCoverage {
  /** Files in the reviewed diff. */
  readonly filesInDiff: number;
  /** Files of the diff the reviewer was given whole or read itself. */
  readonly filesRead: number;
  /** True when the prompt context was cut; the prompt says so to the reviewer too. */
  readonly truncated: boolean;
}

/**
 * Store for {@link VerdictRecord} rows. Only parsed, validated results are
 * ever recorded.
 *
 * The log is append-only: a record is never updated or deleted, so the
 * history of who judged which head, with what, stays auditable.
 */
export interface VerdictStore {
  /**
   * Appends a verdict and assigns its `seq`. Appending the same
   * `(threadKey, headSha, source)` again adds a newer record; readers take the
   * highest `seq`. (Contract v1 described this as "latest write wins"; the
   * observable result for `atHead` and `latest` is unchanged.)
   */
  record(verdict: Omit<VerdictRecord, "recordedAt" | "seq">): Promise<void>;
  /** The newest verdict of each source for exactly this head. */
  atHead(threadKey: string, headSha: string): Promise<VerdictRecord[]>;
  /** The newest verdict of one source at any head, or null. */
  latest(threadKey: string, source: string): Promise<VerdictRecord | null>;
}

/** The verdict store with its full log readable. Extends {@link VerdictStore}; implementations provide both. */
export interface VerdictLog extends VerdictStore {
  /** Every record of a thread in `seq` order, optionally of one source. */
  history(threadKey: string, source?: string): Promise<VerdictRecord[]>;
}

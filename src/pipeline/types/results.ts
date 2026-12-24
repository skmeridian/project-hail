/** The line that opens an agent's structured result block. */
export const RESULT_BEGIN = "HAIL-RESULT-BEGIN";
/** The line that closes an agent's structured result block. */
export const RESULT_END = "HAIL-RESULT-END";

/**
 * A review's conclusion. `unparseable` means no valid result block was found:
 * the review did not happen. It is never read as a pass, whatever the prose,
 * the exit code or the silence around it.
 */
export type Verdict = "pass" | "changes" | "unparseable";

/** How much a finding matters. `BLOCKER` and `MAJOR` make the verdict `changes`; `MINOR` does not. */
export type Severity = "BLOCKER" | "MAJOR" | "MINOR";

/** One thing a reviewer found. All text is model output: untrusted, guarded before posting. */
export interface Finding {
  /** Stable within one review (`F1`, `F2`); dispositions refer to it. */
  readonly id: string;
  readonly severity: Severity;
  readonly title: string;
  readonly body: string;
  readonly file?: string;
  readonly line?: number;
  readonly category?: string;
}

/** What a reviewer hands back. */
export interface ReviewResult {
  readonly verdict: Exclude<Verdict, "unparseable">;
  /** The commit that was reviewed. The host rejects a result naming any other commit. */
  readonly head: string;
  readonly summary: string;
  readonly findings: readonly Finding[];
}

/**
 * What the fixer says it did about one finding.
 * - `fixed`: changed in commit `sha`, optionally with the test that proves it.
 * - `declined`: deliberately not changed, citing the `Spec:` line that justifies it.
 * - `deferred`: left for later, with a note.
 */
export type Disposition =
  | {
      readonly finding: string;
      readonly kind: "fixed";
      readonly sha: string;
      readonly test?: string;
    }
  | {
      readonly finding: string;
      readonly kind: "declined";
      readonly reason: string;
      readonly specRef: string;
    }
  | { readonly finding: string; readonly kind: "deferred"; readonly note: string };

/** A reply the fixer wants posted in a review thread. The host posts it; the agent cannot. */
export interface ThreadReplyRequest {
  readonly threadId: string;
  readonly body: string;
  /** True: the fixer claims the thread is answered. The host resolves it only after the reply is published. */
  readonly resolves: boolean;
}

/**
 * What a fixer hands back. These are claims: the host inspects the workspace
 * and verifies commits, checks and evidence itself before it pushes anything.
 */
export interface FixResult {
  readonly summary: string;
  /** Commits the fixer says it made, oldest first. */
  readonly commits: readonly string[];
  readonly dispositions: readonly Disposition[];
  /** Commands the fixer ran and what they showed. The host re-runs the configured checks regardless. */
  readonly evidence: readonly { readonly command: string; readonly outcome: string }[];
  readonly threadReplies: readonly ThreadReplyRequest[];
}

/** What a conflict resolver hands back. */
export interface ResolveResult {
  readonly resolved: boolean;
  readonly summary: string;
  /** The merge commit the resolver made, when `resolved`. */
  readonly commit?: string;
  /** Files whose conflicts were resolved by judgment (not regenerated). */
  readonly files: readonly string[];
  /** Why it could not resolve, when not `resolved`. */
  readonly reason?: string;
}

/** The role a result block belongs to. */
export type ResultRole = "review" | "fix" | "resolve";

/**
 * The outcome of extracting a result block from an agent's final answer.
 * Exactly one well-formed, schema-valid block is a result; none, several or
 * an invalid one is not, and the step counts as not having happened.
 */
export type ParsedResult<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly why: "missing" | "multiple" | "invalid";
      readonly detail: string;
    };

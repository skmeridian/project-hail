import { HostError } from "../types.js";
import type { CheckRun, MergeMethod } from "../types.js";
import type { Mergeability, NormalisedPayload, PullRequest, Sha } from "../types.js";

/**
 * Additions the GitHub adapter makes to the shared forge contracts. Each one
 * is additive and optional, so code written against the shared types keeps
 * working; they are meant to move into `src/forge/types` and be deleted here.
 */

/**
 * The event payload the GitHub webhook source produces: the shared payload
 * plus a flag for events the bot caused itself.
 */
export interface GitHubEventPayload extends NormalisedPayload {
  /**
   * True when the account that caused the event is one of the bot's own
   * identities. The bot's own writes (a label, a comment, a push) must never
   * start work by themselves, so routing drops or records such an event
   * instead of acting on it. Absent means "not known to be self", never
   * "known to be someone else": the handler still re-reads before it acts.
   */
  readonly selfAuthored?: true;
}

/**
 * Reduces a login to the form used for self-comparison: lower-case, without
 * the `[bot]` suffix GitHub appends to App accounts in some places and not in
 * others. Two spellings of one account must compare equal, or a self-authored
 * event would slip through as foreign.
 */
export function canonicalLogin(login: string): string {
  return login
    .trim()
    .toLowerCase()
    .replace(/\[bot\]$/u, "");
}

/**
 * Why GitHub says a pull request cannot merge right now, as the stable codes
 * of the shared `Mergeability.blockedReasons`. More than one can hold.
 */
export type MergeBlockedReason =
  | "conflicts"
  | "behind-base"
  | "draft"
  /** A required review is missing or changes were requested. */
  | "review-required"
  /** Branch protection or a ruleset blocks the merge; GitHub does not say which rule. */
  | "protection"
  | "checks-unstable"
  /** GitHub has not finished computing mergeability. Not a refusal: wait and re-read. */
  | "unknown";

/**
 * Mergeability with every optional fact of the shared shape filled in.
 * `blockedReasons` is empty exactly when GitHub reports the pull request as
 * mergeable; `unknown` is its own state and must never be read as either
 * "mergeable" or "blocked for good".
 */
export interface GitHubMergeability extends Mergeability {
  /** The head the answer was computed for; a caller holding another head must discard it. */
  readonly headSha: Sha;
  readonly draft: boolean;
  readonly inMergeQueue: boolean;
  /** Native auto-merge is armed. */
  readonly autoMerge: boolean;
  readonly blockedReasons: readonly MergeBlockedReason[];
}

/** A pull request with the GitHub facts the shared shape leaves optional. */
export interface GitHubPullRequest extends PullRequest {
  readonly autoMerge: boolean;
  /** The method native auto-merge will use, when armed. */
  readonly autoMergeMethod?: MergeMethod;
}

/**
 * A check result that always names its commit, with the identity needed to
 * tell a real result from a stale or spoofed one. `sourceId` is
 * `app:<id>:workflow:<path>` for a GitHub Actions check, `app:<id>` for a
 * check run of any other App and `user:<id>` for a commit status: stable
 * ids, never a display name, because anyone with status permission can reuse
 * a name. An Actions check whose workflow could not be read, or whose
 * workflow file differs from the default branch's, has no `sourceId` at all,
 * so it can never satisfy a bound requirement; `otherWorkflow` says so in the
 * second case.
 */
export interface GitHubCheckRun extends CheckRun {
  readonly headSha: Sha;
  /** `check-run`: the Checks API. `status`: a commit status. */
  readonly origin: "check-run" | "status";
  /**
   * For a check produced by a GitHub Actions workflow: the workflow file's
   * path (`.github/workflows/ci.yml`). It is part of `sourceId`, because every
   * workflow reports through the same App and a job name alone can be reused
   * by any workflow, including one the pull request itself adds.
   */
  readonly workflowPath?: string;
  /**
   * Whether the workflow file at this commit is identical (same blob) to the
   * one it was compared with: for `atCommit` the head of the default branch,
   * or of the branch a caller names. False means that one side added or edited it, for
   * example the pull request itself, whose own copy is what a pull request
   * run executes; such a check carries no
   * `sourceId` and must not satisfy a required check. Undefined means "not a
   * workflow check" or "not determined", never "yes".
   */
  readonly workflowMatchesBase?: boolean;
}

/**
 * A refusal by branch protection or a ruleset (required reviews, required
 * checks, a restricted branch). It is a `not_mergeable` (or, for a refused
 * branch deletion, a `protected_branch`) for code that only knows the shared kinds,
 * and a distinct class for code that wants to tell "protection said no" from
 * "GitHub could not do it".
 */
export class ProtectedBranchRefused extends HostError {
  constructor(
    message: string,
    status?: number,
    options?: ErrorOptions & { kind?: "not_mergeable" | "protected_branch" },
  ) {
    super(options?.kind ?? "not_mergeable", message, status, options);
    this.name = "ProtectedBranchRefused";
  }
}

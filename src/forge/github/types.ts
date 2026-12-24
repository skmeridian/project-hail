import { HostError } from "../types.js";
import type { Actor, CheckRun, Comment, IsoTime, MergeMethod } from "../types.js";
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

/** Why GitHub says a pull request cannot merge right now. More than one can hold. */
export type MergeBlockedReason =
  | "conflict"
  | "behind-base"
  | "draft"
  | "protection"
  | "checks-unstable"
  /** GitHub has not finished computing mergeability. Not a refusal: wait and re-read. */
  | "unknown";

/**
 * Mergeability with the detail GitHub reports beyond the shared shape.
 * `blockedReasons` is empty exactly when GitHub reports the pull request as
 * mergeable; `unknown` is its own state and must never be read as either
 * "mergeable" or "blocked for good".
 */
export interface GitHubMergeability extends Mergeability {
  /** The head the answer was computed for; a caller holding another head must discard it. */
  readonly headSha: Sha;
  readonly draft: boolean;
  /** The pull request is in the merge queue. */
  readonly inQueue: boolean;
  /** Native auto-merge is armed. */
  readonly autoMerge: boolean;
  readonly blockedReasons: readonly MergeBlockedReason[];
}

/** A pull request with the GitHub facts the shared shape does not carry yet. */
export interface GitHubPullRequest extends PullRequest {
  /** Native auto-merge, when armed. */
  readonly autoMerge: { readonly method: MergeMethod; readonly enabledBy: Actor | null } | null;
  /** Maintainers may push to the head branch of a fork. Absent where the endpoint does not report it. */
  readonly maintainerCanModify?: boolean;
}

/** A comment with its edit and visibility facts. */
export interface GitHubComment extends Comment {
  /**
   * Who last changed the text: the author when it was never edited, the
   * editor otherwise, and null when the editor's account is gone. A command
   * is trusted only when its last editor is trusted too. Absent where the
   * source endpoint cannot say.
   */
  readonly lastEditor?: Actor | null;
  /** Hidden by a moderator or the author. A minimized comment never counts as a command. */
  readonly minimized?: boolean;
}

/** A check result with the identity and timing needed to tell a real result from a stale or spoofed one. */
export interface GitHubCheckRun extends CheckRun {
  /** The commit the result is for. */
  readonly headSha: Sha;
  /** `check-run`: the Checks API. `status`: a commit status. */
  readonly origin: "check-run" | "status";
  /** The App that produced a check run. A required check binds to this, not only to a name. */
  readonly app?: { readonly id: string; readonly slug?: string };
  readonly createdAt?: IsoTime;
  readonly startedAt?: IsoTime;
  /** Attempt number of the workflow run behind the check, where GitHub reports one. */
  readonly runAttempt?: number;
  /** Branch protection requires this check for the pull request. Absent when not read. */
  readonly required?: boolean;
}

/**
 * A refusal by branch protection or a ruleset (required reviews, required
 * checks, a restricted branch). It is a `not_mergeable` (or, for a refused
 * branch deletion, a `forbidden`) for code that only knows the shared kinds,
 * and a distinct class for code that wants to tell "protection said no" from
 * "GitHub could not do it".
 */
export class ProtectedBranchRefused extends HostError {
  constructor(
    message: string,
    status?: number,
    options?: ErrorOptions & { kind?: "not_mergeable" | "forbidden" },
  ) {
    super(options?.kind ?? "not_mergeable", message, status, options);
    this.name = "ProtectedBranchRefused";
  }
}

/**
 * The checks model: what a check at a commit is, which checks a merge needs,
 * and what the answer for a head commit can be.
 *
 * The raw input shapes here are structurally the same as the forge contract's
 * check result and the pipeline contract's readable value, so a forge adapter's
 * output can be passed in unchanged.
 */

import type { Readable } from "../types.js";

export type { Readable };

/**
 * One named result as a forge adapter reports it: a check run, a commit
 * status, a pipeline job or a build policy. Every text field is untrusted.
 */
export interface RawCheck {
  readonly name: string;
  readonly status: "queued" | "in_progress" | "completed";
  readonly conclusion?:
    | "success"
    | "failure"
    | "cancelled"
    | "skipped"
    | "timed_out"
    | "neutral"
    | "action_required"
    | "unknown";
  /** The commit the result was produced for, when the forge reports it. A result for another commit is stale. */
  readonly headSha?: string;
  /**
   * The identity of the system that produced it (an app, an integration, a CI
   * service), as the forge reports it. A required check can be bound to one, so
   * a result posted under the same name by something else does not satisfy it.
   */
  readonly source?: string;
  /** The pipeline or workflow run it belongs to; needed to ask for a re-run. */
  readonly pipelineId?: string;
  /** Which attempt of the run this is, counting from 1. A higher attempt at the same commit replaces a lower one. */
  readonly runAttempt?: number;
  readonly url?: string;
  /** ISO-8601 time the result was created or queued. The age of an unfinished check is measured from it. */
  readonly createdAt?: string;
  /** ISO-8601 time the run started. */
  readonly startedAt?: string;
  /** ISO-8601 completion time, used to pick the latest of several results with one name. */
  readonly completedAt?: string;
}

/** A required check: a name or glob, optionally bound to the identity that must produce it. */
export interface RequiredSpec {
  /** A check name, or a glob (`*`, `?`). */
  readonly name: string;
  /** When set, only a result from this source satisfies the requirement. */
  readonly source?: string;
}

/**
 * The state of one check for one head commit. Only `success` (and, by
 * configuration, `skipped` and `neutral`) counts towards green; `stale` and
 * `missing` never do.
 *
 * - `stale`: a result exists but for a different commit than the head.
 * - `missing`: the check is required and nothing reported under its name.
 */
export type CheckState =
  | "pending"
  | "running"
  | "success"
  | "failure"
  | "cancelled"
  | "skipped"
  | "neutral"
  | "timed-out"
  | "stale"
  | "missing";

/** Why a `failure` is a failure when the forge said something more specific than "failed". */
export type FailureDetail = "action-required" | "unknown-conclusion";

/** One check, normalised. At most one exists per name for a head. */
export interface NormalisedCheck {
  readonly name: string;
  readonly state: CheckState;
  /** Set when `state` is `failure` for a reason a code fix cannot address. */
  readonly detail?: FailureDetail;
  readonly source?: string;
  readonly pipelineId?: string;
  readonly runAttempt?: number;
  readonly url?: string;
  /** ISO-8601 time an unfinished check has been waiting since (created, else started), when known. */
  readonly since?: string;
  readonly completedAt?: string;
}

/**
 * Check policy for one repository. Durations are milliseconds; the
 * configuration loader has already parsed and validated them.
 */
export interface ChecksConfig {
  /** Checks a merge needs, in addition to what the forge requires. */
  readonly required: readonly RequiredSpec[];
  /** Names or globs removed from the required set and from consideration. */
  readonly ignore: readonly string[];
  /** `required`: only the required set decides. `all`: every reported check that is not ignored decides too. */
  readonly scope: "required" | "all";
  /** An empty required set is green only when this is true. The default must be false. */
  readonly allowNoChecks: boolean;
  /** Whether a `skipped` required check counts as passed. An explicit decision: there is no built-in answer. */
  readonly skippedPasses: boolean;
  /** Whether a `neutral` required check counts as passed. */
  readonly neutralPasses: boolean;
  /** How long a head may wait for its checks before the wait becomes a block. */
  readonly deadlineMs: number;
  /**
   * How long one check may sit queued or running before it is treated as
   * stuck. A forge can leave a check queued forever; this turns that into one
   * notice instead of an endless wait.
   */
  readonly stuckAfterMs: number;
  /** What a real failure leads to: a fixer run, or a block for a human. */
  readonly onFailure: "fix" | "block";
  /** Automatic re-runs allowed per check and head for infrastructure, cancelled and timed-out results. */
  readonly maxInfrastructureReruns: number;
  /** Names or globs of checks known to be flaky; each is re-run once before its failure is believed. */
  readonly flaky: readonly string[];
  /** Case-insensitive substrings that mark a failure log as an infrastructure problem. */
  readonly infrastructureMarkers: readonly string[];
}

/** The answer for a head commit. Everything except `green` stops a merge. */
export type ChecksVerdictKind = "green" | "pending" | "red" | "missing" | "unreadable";

/**
 * The checks verdict for one head commit. It names the head it is valid for:
 * a verdict says nothing about any other commit.
 */
export interface ChecksVerdict {
  readonly verdict: ChecksVerdictKind;
  /** The head commit the verdict is for. */
  readonly head: string;
  /** Stable lowercase code for logs and notices. */
  readonly reason: string;
  /** The result that decided each requirement, sorted by name. */
  readonly checks: readonly NormalisedCheck[];
  /** Subsets of `checks`, sorted by name. */
  readonly failing: readonly NormalisedCheck[];
  readonly waiting: readonly NormalisedCheck[];
  readonly absent: readonly NormalisedCheck[];
}

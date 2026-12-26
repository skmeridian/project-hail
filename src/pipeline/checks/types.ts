/**
 * The checks model: what a check at a commit is, which checks a merge needs,
 * and what the answer for a head commit can be.
 *
 * The raw input shapes here are structurally the same as the forge contract's
 * check result and the pipeline contract's readable value, so a forge adapter's
 * output can be passed in unchanged.
 */

import type { OtherWorkflow } from "../../forge/types.js";
import type { Readable } from "../types.js";

export type { Readable };

/**
 * One named result as a forge adapter reports it: a check run, a commit
 * status, a pipeline job or a build policy. Every text field is untrusted.
 */
export interface RawCheck {
  readonly name: string;
  readonly status: "queued" | "in_progress" | "completed";
  /** The forge says that it does not start before somebody allows it. */
  readonly awaitsPerson?: true;
  readonly conclusion?:
    | "success"
    | "failure"
    | "cancelled"
    | "skipped"
    | "timed_out"
    | "neutral"
    | "action_required"
    | "unknown";
  /**
   * The commit the result was produced for. A result for another commit is
   * stale, and so is a result that names no commit: "the forge was asked for
   * this head" proves nothing about what came back, and a verdict binds to
   * one commit.
   */
  readonly headSha?: string;
  /** Display name of the system that produced it. For people and logs only: anyone posting a status chooses it. */
  readonly source?: string;
  /**
   * Stable identity of the producer (an app or integration id), as the forge
   * reports it. A required check is bound to this, never to the display
   * `source`, so a result posted under the same name by something else does
   * not satisfy it.
   */
  readonly sourceId?: string;
  /** The forge withholds `sourceId`, because the commit holds another version of the workflow file. Explains, never satisfies. */
  readonly otherWorkflow?: OtherWorkflow;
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

/** A required check: a name or glob, bound to the identity that must produce it. */
export interface RequiredSpec {
  /** A check name, or a glob (`*`, `?`). */
  readonly name: string;
  /**
   * The producer id (`RawCheck.sourceId`) whose result satisfies the
   * requirement. A requirement must name one. Without it the requirement is
   * unbound and is never satisfied (the verdict says `required-unbound`):
   * any account with status permission can post a passing result under a
   * known name, so "whoever reports" is not an acceptable producer.
   */
  readonly sourceId?: string;
  /**
   * Set on an entry the code host itself requires. The host's own matching
   * then applies: without a `sourceId` any producer that has an id counts,
   * and a `sourceId` also covers the more specific ids below it (`app:1`
   * covers `app:1:workflow:ci.yml`). Never set from configuration.
   */
  readonly byHost?: true;
  /** Set with `byHost` when the host itself matches the name as a pattern. */
  readonly pattern?: true;
}

/**
 * A read that failed for a reason expected to pass by itself (a timeout, a
 * dropped connection, a server error). It still counts as unreadable for the
 * decision at hand, but the right reaction is to retry, not to stop and tell
 * a person.
 */
export interface TransientRead {
  readonly ok: false;
  readonly why: "transient";
  readonly detail?: string;
}

/** A {@link Readable} whose failure may also be transient. */
export type Read<T> = Readable<T> | TransientRead;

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

/**
 * Why a check is in its state when there is more to say than the state:
 * a `failure` the forge qualified, a `stale` result that named no commit, or
 * a `missing` requirement that no producer is allowed to satisfy or whose
 * producer's workflow file has another version at this commit.
 */
export type FailureDetail =
  "action-required" | "unknown-conclusion" | "no-commit" | "unbound" | "other-workflow";

/** One check, normalised. At most one exists per name for a head. */
export interface NormalisedCheck {
  readonly name: string;
  readonly state: CheckState;
  /** As in {@link RawCheck}, on a `pending` one. */
  readonly awaitsPerson?: true;
  /** Set when the state alone does not say why; see {@link FailureDetail}. */
  readonly detail?: FailureDetail;
  readonly source?: string;
  /** The producer's stable id; with `name` it is the identity a result is kept under. */
  readonly sourceId?: string;
  /** As in {@link RawCheck}, and on a `missing` requirement with the detail `other-workflow`. */
  readonly otherWorkflow?: OtherWorkflow;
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
  /** Set on an `unreadable` verdict whose cause should pass by itself: retry rather than tell a person. */
  readonly transient?: boolean;
  /** The result that decided each requirement, sorted by name. */
  readonly checks: readonly NormalisedCheck[];
  /** Subsets of `checks`, sorted by name. */
  readonly failing: readonly NormalisedCheck[];
  readonly waiting: readonly NormalisedCheck[];
  readonly absent: readonly NormalisedCheck[];
}

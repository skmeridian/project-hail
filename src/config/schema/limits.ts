import { z } from "zod";
import { tryParseDuration } from "../../util/duration.js";
import { LIMIT_BOUNDS } from "../../util/limitBounds.js";
import type { LimitBoundKey } from "../../util/limitBounds.js";
import { duration, globs, text } from "./primitives.js";

/**
 * A whole number from 1 up to the hard ceiling of the named limit. There is
 * no value that means "unbounded": zero and anything above the ceiling are
 * refused when the file loads.
 */
export const boundedCount = (key: LimitBoundKey) =>
  z
    .int()
    .min(1)
    .max(
      LIMIT_BOUNDS[key].ceiling,
      `must be at most ${String(LIMIT_BOUNDS[key].ceiling)}, the hard ceiling of this limit`,
    );

/** A duration no longer than the hard ceiling of the named limit. */
const boundedDuration = (key: LimitBoundKey) =>
  duration.refine(
    (value) => (tryParseDuration(value) ?? Infinity) <= LIMIT_BOUNDS[key].ceiling,
    `must be at most ${String(LIMIT_BOUNDS[key].ceiling / 86_400_000)}d, the hard ceiling of this limit`,
  );

/** What a size limit does when passed. Past its hard ceiling a size limit always stops. */
export const SIZE_ACTIONS = ["stop", "park", "warn"] as const;
/** What a loop bound does when reached. There is no `warn`: a bound that only warned would bound nothing. */
export const BOUND_ACTIONS = ["stop", "park"] as const;

const sizeLimit = (key: LimitBoundKey, action: (typeof SIZE_ACTIONS)[number] = "stop") =>
  z
    .strictObject({
      max: boundedCount(key).default(LIMIT_BOUNDS[key].default),
      action: z.enum(SIZE_ACTIONS).default(action),
    })
    .prefault({});

const loopBound = (key: LimitBoundKey, action: (typeof BOUND_ACTIONS)[number] = "stop") =>
  z
    .strictObject({
      max: boundedCount(key).default(LIMIT_BOUNDS[key].default),
      action: z.enum(BOUND_ACTIONS).default(action),
    })
    .prefault({});

const rounds = (step: "fix" | "review" | "external") => ({
  /** Rounds of this step at one head commit. A new commit starts a new count. */
  max_rounds_per_head: loopBound(`${step}.max_rounds_per_head`),
  /** Rounds of this step over the whole life of the pull request. A new commit does not reset it, so a person decides: `park`. */
  max_rounds_per_pr: loopBound(`${step}.max_rounds_per_pr`, "park"),
});

/**
 * Size limits and loop bounds of one repository. Every figure is computed by
 * the host from the diff and from recorded rounds, never judged by a model,
 * and every limit has a default and a hard ceiling.
 */
export const limits = z
  .strictObject({
    /** Path patterns left out of the size limits, for generated or vendored files. Only the operator can list them. */
    excluded_paths: globs.default([]),
    /** Lockfiles left out when their manifest is in the same directory, in the base branch too. Omitted: the built-in list. */
    lockfiles: z
      .array(z.strictObject({ lockfile: text, manifests: z.array(text).min(1) }))
      .optional(),
    pr: z
      .strictObject({
        max_changed_lines: sizeLimit("pr.max_changed_lines"),
        max_files: sizeLimit("pr.max_files"),
      })
      .prefault({}),
    file: z.strictObject({ max_lines: sizeLimit("file.max_lines", "warn") }).prefault({}),
    fix: z
      .strictObject({
        max_changed_lines_per_round: sizeLimit("fix.max_changed_lines_per_round"),
        /** How far fixer commits may grow the pull request beyond its size at opt-in. */
        max_growth: z
          .strictObject({
            percent: boundedCount("fix.max_growth.percent").default(
              LIMIT_BOUNDS["fix.max_growth.percent"].default,
            ),
            floor_lines: boundedCount("fix.max_growth.floor_lines").default(
              LIMIT_BOUNDS["fix.max_growth.floor_lines"].default,
            ),
            /** The most lines all fixes together may change, whatever the two above allow. */
            max_lines: boundedCount("fix.max_growth.max_lines").default(
              LIMIT_BOUNDS["fix.max_growth.max_lines"].default,
            ),
            action: z.enum(SIZE_ACTIONS).default("stop"),
          })
          .prefault({}),
        ...rounds("fix"),
      })
      .prefault({}),
    review: z.strictObject(rounds("review")).prefault({}),
    external: z
      .strictObject({
        ...rounds("external"),
        /** Requests at one commit that no reviewer answered with a verdict: a refusal, silence or a used-up allowance. */
        max_unanswered_per_head: loopBound("external.max_unanswered_per_head"),
        /** The same over the whole life of the pull request, because every new commit starts the count above again. */
        max_unanswered_per_pr: loopBound("external.max_unanswered_per_pr", "park"),
      })
      .prefault({}),
    /** Conflict resolutions by a model, and updates from the base branch that led to a new review. */
    update: z
      .strictObject({
        /** Tries of a model at one conflicting file since the last confirmed success on it. */
        max_attempts_per_file: loopBound("update.max_attempts_per_file"),
        max_rounds_per_pr: loopBound("update.max_rounds_per_pr", "park"),
      })
      .prefault({}),
    /** Time in which jobs of the pull request were running since the loop started; waiting and queueing are not counted. */
    max_elapsed: z
      .strictObject({
        max: boundedDuration("max_elapsed").default("12h"),
        action: z.enum(BOUND_ACTIONS).default("park"),
      })
      .prefault({}),
    /** When the loop counts as not converging. */
    no_progress: z
      .strictObject({
        max_repeated_findings: boundedCount("no_progress.max_repeated_findings").default(
          LIMIT_BOUNDS["no_progress.max_repeated_findings"].default,
        ),
        stalled_rounds: boundedCount("no_progress.stalled_rounds").default(
          LIMIT_BOUNDS["no_progress.stalled_rounds"].default,
        ),
        flip_flop_rounds: boundedCount("no_progress.flip_flop_rounds").default(
          LIMIT_BOUNDS["no_progress.flip_flop_rounds"].default,
        ),
        action: z.enum(BOUND_ACTIONS).default("park"),
      })
      .prefault({}),
    /** How long a parked pull request waits for a command before the wait ends with a notice. */
    park_timeout: boundedDuration("park_timeout").default("7d"),
  })
  .prefault({});

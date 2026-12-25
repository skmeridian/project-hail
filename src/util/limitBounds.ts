/**
 * The default and the hard ceiling of every size limit and loop bound.
 *
 * One table, read by the configuration schema (which refuses a value above
 * the ceiling or below 1) and by the loop governor (which clamps again, so a
 * limit raised by a per-pull-request grant still cannot pass its ceiling).
 *
 * Invariant: every bound is finite and at least 1. There is no value that
 * means "unbounded"; zero is not accepted anywhere.
 */
export interface LimitBound {
  readonly default: number;
  /** The highest value configuration or a grant can ever reach. */
  readonly ceiling: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Keys are the configuration paths under `limits`. Times are in milliseconds. */
export const LIMIT_BOUNDS = {
  "pr.max_changed_lines": { default: 1000, ceiling: 20_000 },
  "pr.max_files": { default: 60, ceiling: 1000 },
  "file.max_lines": { default: 1000, ceiling: 20_000 },
  "fix.max_changed_lines_per_round": { default: 300, ceiling: 5000 },
  "fix.max_growth.percent": { default: 50, ceiling: 500 },
  "fix.max_growth.floor_lines": { default: 200, ceiling: 5000 },
  "fix.max_growth.max_lines": { default: 500, ceiling: 20_000 },
  "fix.max_rounds_per_head": { default: 2, ceiling: 10 },
  "fix.max_rounds_per_pr": { default: 8, ceiling: 30 },
  "review.max_rounds_per_head": { default: 2, ceiling: 10 },
  "review.max_rounds_per_pr": { default: 10, ceiling: 40 },
  "external.max_rounds_per_head": { default: 3, ceiling: 10 },
  "external.max_rounds_per_pr": { default: 8, ceiling: 30 },
  "external.max_unanswered_per_head": { default: 3, ceiling: 10 },
  "external.max_unanswered_per_pr": { default: 12, ceiling: 40 },
  "update.max_attempts_per_file": { default: 2, ceiling: 5 },
  "update.max_rounds_per_pr": { default: 5, ceiling: 30 },
  max_elapsed: { default: 12 * HOUR, ceiling: 30 * DAY },
  park_timeout: { default: 7 * DAY, ceiling: 30 * DAY },
  "no_progress.max_repeated_findings": { default: 3, ceiling: 5 },
  "no_progress.stalled_rounds": { default: 3, ceiling: 10 },
  "no_progress.flip_flop_rounds": { default: 3, ceiling: 10 },
} as const satisfies Readonly<Record<string, LimitBound>>;

/** A key of {@link LIMIT_BOUNDS}. */
export type LimitBoundKey = keyof typeof LIMIT_BOUNDS;

/**
 * Brings a number into `[1, ceiling]` for the named limit. Anything that is
 * not a finite number becomes the default, so a corrupt value can tighten a
 * limit back to its default but never remove it.
 */
export function clampToBound(key: LimitBoundKey, value: number): number {
  const bound = LIMIT_BOUNDS[key];
  if (!Number.isFinite(value)) return bound.default;
  return Math.min(bound.ceiling, Math.max(1, Math.floor(value)));
}

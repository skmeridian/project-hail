import { clampToBound, LIMIT_BOUNDS } from "../../util/limitBounds.js";
import type {
  ChangeMeasure,
  LimitAction,
  SizeEvaluation,
  FixTotals,
  SizeFacts,
  SizeFinding,
  SizeLimit,
  SizeLimitId,
  SizeLimitsConfig,
} from "./sizeTypes.js";

const SEVERITY: Readonly<Record<SizeEvaluation["outcome"], number>> = {
  ok: 0,
  warn: 1,
  park: 2,
  stop: 3,
};

/**
 * The hard ceiling of each size limit. `fix.max_growth` is an allowance in
 * changed lines, so it shares the ceiling of `pr.max_changed_lines`.
 */
export const SIZE_CEILING: Readonly<Record<SizeLimitId, number>> = {
  "pr.max_changed_lines": LIMIT_BOUNDS["pr.max_changed_lines"].ceiling,
  "pr.max_files": LIMIT_BOUNDS["pr.max_files"].ceiling,
  "file.max_lines": LIMIT_BOUNDS["file.max_lines"].ceiling,
  "fix.max_changed_lines_per_round": LIMIT_BOUNDS["fix.max_changed_lines_per_round"].ceiling,
  "fix.max_growth": LIMIT_BOUNDS["pr.max_changed_lines"].ceiling,
};

/** The configured action below the hard ceiling; past the ceiling always `stop`, whatever was configured. */
function actionAt(limit: SizeLimitId, configured: LimitAction, actual: number): LimitAction {
  return actual > SIZE_CEILING[limit] ? "stop" : configured;
}

function over(
  limit: Exclude<SizeLimitId, "fix.max_growth">,
  configured: SizeLimit,
  actual: number,
): SizeFinding[] {
  const max = clampToBound(limit, configured.max);
  if (actual <= max) return [];
  const action = actionAt(limit, configured.action, actual);
  return [{ limit, action, fixable: false, actual, max }];
}

/**
 * `file.max_lines`, for files the change touches. A file blocks only when
 * the change took it over the limit or made it longer while over; a file that
 * was already too long and did not grow is advice, whatever the action says.
 * A file whose line counts are unknown, or that was removed, is not judged.
 */
function fileFindings(facts: SizeFacts, configured: SizeLimit): SizeFinding[] {
  const max = clampToBound("file.max_lines", configured.max);
  const found: SizeFinding[] = [];
  for (const file of facts.pr.counted) {
    const after = file.linesAfter;
    if (after === null || after <= max) continue;
    const before = file.linesBefore ?? 0;
    const caused = before <= max || after > before;
    const base = { limit: "file.max_lines", fixable: false, actual: after, max } as const;
    found.push(
      caused
        ? { ...base, action: actionAt("file.max_lines", configured.action, after), path: file.path }
        : { ...base, action: "warn", path: file.path, preexisting: true },
    );
  }
  return found;
}

/** A size limit with the figure it is judged on. */
export interface SizeBound {
  readonly limit: SizeLimitId;
  readonly action: LimitAction;
  readonly actual: number;
  readonly max: number;
  readonly beforeUnknown?: true;
}

function growthBound(fixes: FixTotals | undefined, config: SizeLimitsConfig): SizeBound[] {
  if (fixes === undefined) return [];
  const growth = config.fix.maxGrowth;
  const before = Math.max(0, fixes.changedLinesBefore ?? 0);
  const percent = clampToBound("fix.max_growth.percent", growth.percent);
  const floor = clampToBound("fix.max_growth.floor_lines", growth.floorLines);
  const allowance = Math.max(floor, Math.ceil((before * percent) / 100));
  const max = Math.min(clampToBound("fix.max_growth.max_lines", growth.maxLines), allowance);
  const actual = fixes.changedLinesByFixes;
  const unknown = fixes.changedLinesBefore === null ? { beforeUnknown: true as const } : {};
  return [{ limit: "fix.max_growth", action: growth.action, actual, max, ...unknown }];
}

function growthFindings(fixes: FixTotals | undefined, config: SizeLimitsConfig): SizeFinding[] {
  return growthBound(fixes, config).flatMap(({ limit, action, actual, ...bound }) =>
    actual <= bound.max
      ? []
      : [{ limit, action: actionAt(limit, action, actual), fixable: false, actual, ...bound }],
  );
}

/**
 * The limits on what a fixer may push: the lines of this round, and the lines
 * of all its pushes together, this round included. Judged before the push.
 */
export function fixPushFindings(
  round: number,
  fixes: FixTotals | undefined,
  config: SizeLimitsConfig,
): SizeFinding[] {
  return [
    ...over("fix.max_changed_lines_per_round", config.fix.maxChangedLinesPerRound, round),
    ...growthFindings(fixes, config),
  ];
}

/**
 * The limits on the whole pull request that a fix would break: with it, the
 * change would measure `pull`. A limit that only warns is left to the review
 * of the pushed commit, which names it in that commit's one warning.
 */
export function pullPushFindings(pull: ChangeMeasure, config: SizeLimitsConfig): SizeFinding[] {
  return evaluateSizeLimits({ pr: pull }, config).findings.filter(
    ({ action }) => action !== "warn",
  );
}

/**
 * The limits a fix can run into by adding lines, with the lines used so far:
 * the whole pull request, and the growth by fixes when it is known. A limit
 * that only warns stops nothing below its hard ceiling, so the ceiling is
 * its bound here.
 */
export function lineBounds(facts: SizeFacts, config: SizeLimitsConfig): SizeBound[] {
  const { max, action } = config.pr.maxChangedLines;
  const limit = "pr.max_changed_lines";
  const whole: SizeBound = {
    limit,
    action,
    actual: facts.pr.changedLines,
    max: clampToBound(limit, max),
  };
  return [whole, ...growthBound(facts.fixes, config)].map((bound) =>
    bound.action === "warn" ? { ...bound, action: "stop", max: SIZE_CEILING[bound.limit] } : bound,
  );
}

/** The most lines one fix may change, whatever room the other limits leave. */
export function linesPerRound(config: SizeLimitsConfig): number {
  const { max, action } = config.fix.maxChangedLinesPerRound;
  const limit = "fix.max_changed_lines_per_round";
  return action === "warn" ? SIZE_CEILING[limit] : clampToBound(limit, max);
}

/**
 * Applies every size limit to a measured change.
 *
 * Invariants: the figures come from the diff alone (no model is asked). Every
 * finding is `fixable: false`, so no size finding can start or continue a fix
 * loop. A limit equal to the measured value is not passed. Configured values
 * are clamped to their hard ceilings again here, so no caller can pass an
 * unbounded limit, and a value past a hard ceiling is always `stop`: `warn`
 * and `park` apply only below it (an extension could never cover it). Findings come in a fixed order (pull request, files by
 * path, fix round, growth) and `outcome` is the most severe action among them.
 */
export function evaluateSizeLimits(facts: SizeFacts, config: SizeLimitsConfig): SizeEvaluation {
  const findings: SizeFinding[] = [
    ...over("pr.max_changed_lines", config.pr.maxChangedLines, facts.pr.changedLines),
    ...over("pr.max_files", config.pr.maxFiles, facts.pr.files),
    ...fileFindings(facts, config.file.maxLines),
    ...(facts.fixRound === undefined
      ? growthFindings(facts.fixes, config)
      : fixPushFindings(facts.fixRound.changedLines, facts.fixes, config)),
  ];
  let outcome: "ok" | LimitAction = "ok";
  for (const finding of findings) {
    if (SEVERITY[finding.action] > SEVERITY[outcome]) outcome = finding.action;
  }
  return { outcome, findings };
}

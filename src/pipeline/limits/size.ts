import { clampToBound } from "../../util/limitBounds.js";
import type {
  LimitAction,
  SizeEvaluation,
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

function over(
  limit: Exclude<SizeLimitId, "fix.max_growth">,
  configured: SizeLimit,
  actual: number,
): SizeFinding[] {
  const max = clampToBound(limit, configured.max);
  return actual > max ? [{ limit, action: configured.action, fixable: false, actual, max }] : [];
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
        ? { ...base, action: configured.action, path: file.path }
        : { ...base, action: "warn", path: file.path, preexisting: true },
    );
  }
  return found;
}

function growthFindings(facts: SizeFacts, config: SizeLimitsConfig): SizeFinding[] {
  if (facts.fixes === undefined) return [];
  const growth = config.fix.maxGrowth;
  const atOptIn = Math.max(0, facts.fixes.changedLinesAtOptIn);
  const percent = clampToBound("fix.max_growth.percent", growth.percent);
  const floor = clampToBound("fix.max_growth.floor_lines", growth.floorLines);
  const max = Math.max(floor, Math.ceil((atOptIn * percent) / 100));
  const actual = facts.fixes.changedLinesByFixes;
  return actual > max
    ? [{ limit: "fix.max_growth", action: growth.action, fixable: false, actual, max }]
    : [];
}

/**
 * Applies every size limit to a measured change.
 *
 * Invariants: the figures come from the diff alone (no model is asked). Every
 * finding is `fixable: false`, so no size finding can start or continue a fix
 * loop. A limit equal to the measured value is not passed. Configured values
 * are clamped to their hard ceilings again here, so no caller can pass an
 * unbounded limit. Findings come in a fixed order (pull request, files by
 * path, fix round, growth) and `outcome` is the most severe action among them.
 */
export function evaluateSizeLimits(facts: SizeFacts, config: SizeLimitsConfig): SizeEvaluation {
  const findings: SizeFinding[] = [
    ...over("pr.max_changed_lines", config.pr.maxChangedLines, facts.pr.changedLines),
    ...over("pr.max_files", config.pr.maxFiles, facts.pr.files),
    ...fileFindings(facts, config.file.maxLines),
    ...(facts.fixRound === undefined
      ? []
      : over(
          "fix.max_changed_lines_per_round",
          config.fix.maxChangedLinesPerRound,
          facts.fixRound.changedLines,
        )),
    ...growthFindings(facts, config),
  ];
  let outcome: "ok" | LimitAction = "ok";
  for (const finding of findings) {
    if (SEVERITY[finding.action] > SEVERITY[outcome]) outcome = finding.action;
  }
  return { outcome, findings };
}

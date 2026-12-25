import { formatPath, type ConfigIssue } from "../errors.js";
import { reviewStagesOf } from "../reviewStages.js";
import type { HailConfig } from "../types.js";

/**
 * One warning per repository whose external review is required but could
 * never pass, because too few of its reviewers have any way to approve.
 *
 * Derived from the definitions alone. A service that can approve on paper
 * and never does cannot be seen from here; the guide covers that.
 */
export function noPassWarnings(config: HailConfig): ConfigIssue[] {
  const warnings: ConfigIssue[] = [];
  for (const repo of Object.values(config.repos)) {
    if (repo.mode === "off" || reviewStagesOf(repo).external !== "required") continue;
    const { reviewers, mode, quorum } = repo.external_review;
    const mute = reviewers.filter((id) => {
      const reviewer = config.reviewers[id];
      return reviewer?.type === "comment-pattern" && reviewer.approve_pattern === undefined;
    });
    const needed = mode === "all" ? reviewers.length : mode === "any" ? 1 : (quorum ?? 1);
    if (reviewers.length - mute.length >= needed) continue;
    warnings.push({
      path: formatPath(["repos", repo.slug, "external_review", "reviewers"]),
      message:
        "can never pass, although the external review is required, so every pull request would stop there: " +
        `${mute.join(", ")} can only raise findings, because approve_pattern is not set. ` +
        "Set it if you know how an approval looks, or set review.external to advisory",
    });
  }
  return warnings;
}

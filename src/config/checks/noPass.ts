import { formatPath, type ConfigIssue } from "../errors.js";
import { isLineAnchored } from "../../util/lineAnchor.js";
import { reviewStagesOf } from "../reviewStages.js";
import type { HailConfig } from "../types.js";

/** `^` and nothing but literal characters: anchored without a word, as `^👍` is. */
const ANCHORED_LITERAL = /^\^[^\\[\](){}|.*+?]+$/u;

/**
 * One warning per repository whose external review is required but could
 * never pass, because too few of its reviewers have any way to approve, and
 * one per reviewer of such a repository whose written approval would never
 * count, because nothing ties it to a commit, or whose approving words match
 * in the middle of a sentence.
 *
 * Derived from the definitions alone. A service that can approve on paper
 * and never does cannot be seen from here; the guide covers that.
 */
export function noPassWarnings(config: HailConfig): ConfigIssue[] {
  const warnings: ConfigIssue[] = [];
  const unbound = new Set<string>();
  const loose = new Set<string>();
  for (const repo of Object.values(config.repos)) {
    if (repo.mode === "off" || reviewStagesOf(repo).external !== "required") continue;
    const { reviewers, mode, quorum } = repo.external_review;
    const mute = reviewers.filter((id) => {
      const reviewer = config.reviewers[id];
      return reviewer?.type === "comment-pattern" && reviewer.approve_pattern === undefined;
    });
    const needed = mode === "all" ? reviewers.length : mode === "any" ? 1 : (quorum ?? 1);
    for (const id of reviewers) {
      const reviewer = config.reviewers[id];
      if (reviewer?.type !== "comment-pattern" || reviewer.approve_pattern === undefined) continue;
      const { approve_pattern: approval } = reviewer;
      if (!loose.has(id) && !isLineAnchored(approval) && !ANCHORED_LITERAL.test(approval)) {
        loose.add(id);
        warnings.push({
          path: formatPath(["reviewers", id, "approve_pattern"]),
          message:
            "is not bound to the start of a line, so it can match in the middle of a sentence that approves nothing: " +
            '"No issues found" also matches "I cannot say: No issues found". ' +
            "Begin it with ^ and then at least one whole word of the reviewer's own, and put alternatives in a group (?:...)",
        });
      }
      if (unbound.has(id) || reviewer.commit_pattern !== undefined) continue;
      unbound.add(id);
      warnings.push({
        path: formatPath(["reviewers", id, "commit_pattern"]),
        message:
          "is not set, so an approval that this reviewer writes in a comment never counts: nothing says which commit it is for. " +
          "Only an approval in a review on the code host counts, because the host records its commit. " +
          "Set it to the reviewer's own wording around the commit id if it answers in comments. " +
          "allow_time_bound_approval does not replace it: Hail cannot tell yet when a pull request last came to a commit",
      });
    }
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

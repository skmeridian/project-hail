import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * `merge.mode: auto-merge` and `merge.strategy: fast-forward` load, and the
 * merge call has no way to send either. One error where Hail itself would
 * merge with them. A person merging, a repository that is off, and
 * `fast-forward` beside a merge queue (the queue does not use the strategy)
 * are quiet.
 */
export function unbuiltMergeProblems(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos).flatMap(({ slug, mode, merge }) => {
    if (mode === "off") return [];
    const issues: ConfigIssue[] = [];
    if (merge.mode === "auto-merge") {
      issues.push({
        path: formatPath(["repos", slug, "merge", "mode"]),
        message: "is not built yet, so use direct or queue",
      });
    }
    if (
      merge.strategy === "fast-forward" &&
      (merge.mode === "direct" || merge.mode === "auto-merge")
    ) {
      issues.push({
        path: formatPath(["repos", slug, "merge", "strategy"]),
        message: "is not built yet, so use squash, merge or rebase",
      });
    }
    return issues;
  });
}

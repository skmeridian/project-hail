import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * One warning per repository that publishes Hail's own check and merges
 * through a queue. The queue tests a commit of its own, which no review saw,
 * so Hail publishes nothing there and a rule that asks for the check waits.
 */
export function publishWarnings(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos)
    .filter(({ mode, checks, merge }) => {
      return mode !== "off" && checks.publish.enabled && merge.mode === "queue";
    })
    .map(({ slug, checks }) => ({
      path: formatPath(["repos", slug, "checks", "publish", "enabled"]),
      message: `does not work together with a required check in a merge queue: the queue tests a commit of its own, and Hail does not publish ${checks.publish.review} there. Do not require that check on a branch with a queue`,
    }));
}

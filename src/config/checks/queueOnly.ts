import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * A check that runs only in the merge queue is skipped on the pull request.
 * Where a skipped check does not count as passed, the gate waits for it on
 * every pull request and nothing ever reaches the queue.
 */
export function queueOnlyWarnings(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos).flatMap(({ slug, mode, checks }) =>
    mode === "off" || checks.queue_only.length === 0 || checks.skipped_passes
      ? []
      : [
          {
            path: formatPath(["repos", slug, "checks", "queue_only"]),
            message:
              "names checks that are skipped on a pull request, and checks.skipped_passes is off: " +
              "the gate waits for them there. Set checks.skipped_passes to true",
          },
        ],
  );
}

import { parseDuration } from "../../util/duration.js";
import { formatPath } from "../errors.js";
import type { ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

const SHORT_MS = 15 * 60_000;

/**
 * One warning per repository where a turn in the merge order is shorter than
 * checks and a review take as a rule: the one in front is then skipped before
 * it can be ready, and the order saves nothing. Only where the order applies.
 */
export function shortTurnWarnings(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos).flatMap(({ slug, mode, merge, queue }) =>
    mode !== "live" ||
    merge.mode !== "direct" ||
    queue.conflict_order === "off" ||
    parseDuration(queue.conflict_wait) >= SHORT_MS
      ? []
      : [
          {
            path: formatPath(["repos", slug, "queue", "conflict_wait"]),
            message:
              `is ${queue.conflict_wait}, so a pull request can lose its turn while its checks still run. ` +
              "Set it longer than your slowest checks plus one review",
          },
        ],
  );
}

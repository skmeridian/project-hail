import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * One warning per commit template that no merge will use, because somebody
 * else writes the message: the merge queue, the commits themselves, or a code
 * host whose adapter sends none.
 */
export function mergeMessageWarnings(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos).flatMap(({ slug, mode, merge, forge }) => {
    if (mode === "off") return [];
    const why =
      merge.mode === "queue"
        ? "the merge queue takes no message, so the code host writes its own. Set the default message for merges in the repository's settings there"
        : merge.strategy === "rebase" || merge.strategy === "fast-forward"
          ? `a ${merge.strategy} merge writes no commit of its own`
          : config.forges[forge]?.kind !== "github"
            ? "Hail sends a commit message to GitHub only"
            : null;
    if (why === null) return [];
    return (["title_template", "body_template"] as const)
      .filter((name) => merge[name] !== undefined)
      .map((name) => ({
        path: formatPath(["repos", slug, "merge", name]),
        message: `has no effect: ${why}`,
      }));
  });
}

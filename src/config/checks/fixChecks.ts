import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * One note per repository whose fixes are pushed without a check of the
 * host's own: `checks.commands` is empty, or `fix.verify_checks` is off.
 */
export function fixCheckNotes(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos).flatMap((repo): ConfigIssue[] => {
    if (repo.mode === "off" || !repo.fix.enabled) return [];
    const after =
      "so Hail runs nothing before it pushes a fix; " +
      "the checks of the code host and the next review are the first to look at it";
    if (!repo.fix.verify_checks) {
      return [
        {
          path: formatPath(["repos", repo.slug, "fix", "verify_checks"]),
          message: `is false, ${after}`,
        },
      ];
    }
    if (repo.checks.commands.length > 0) return [];
    return [
      {
        path: formatPath(["repos", repo.slug, "checks", "commands"]),
        message: `is empty, ${after}`,
      },
    ];
  });
}

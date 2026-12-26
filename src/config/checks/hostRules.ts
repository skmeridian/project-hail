import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/** The kinds of code host whose rules about a merge Hail reads. Agrees with the capability `requiredChecks`. */
const READ_ON: ReadonlySet<string> = new Set(["github", "gitea"]);

/**
 * One note per repository on a code host whose rules Hail cannot read.
 *
 * The gate knows nothing about required checks, approvals or a merge queue
 * there, so it cannot refuse for them. A note and not a warning: it is a
 * limit of Hail, and no setting removes it.
 */
export function unreadHostRuleNotes(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos).flatMap((repo) => {
    const kind = config.forges[repo.forge]?.kind;
    if (repo.mode === "off" || kind === undefined || READ_ON.has(kind)) return [];
    return [
      {
        path: formatPath(["repos", repo.slug, "forge"]),
        message:
          `is on ${kind}, where Hail does not read the rules of the target branch: required checks and approvals set there ` +
          "are not looked at before a merge. Only the code host enforces them, so do not let Hail's account bypass them, " +
          "and name the required checks in checks.required",
      },
    ];
  });
}

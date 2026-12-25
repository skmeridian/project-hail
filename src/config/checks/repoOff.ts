import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * One note per repository that is switched off: in which order to do it.
 * The check has no database, so it cannot say whether anything is queued.
 */
export function repoOffNotes(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos)
    .filter((repo) => repo.mode === "off")
    .map((repo) => ({
      path: formatPath(["repos", repo.slug, "mode"]),
      message:
        "is off. Hail does nothing there, so it cannot take out what it already put into a merge queue. " +
        "Set mode: shadow first and let the worker run until its entries are gone (within about five minutes), then set off",
    }));
}

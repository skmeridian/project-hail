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
        "is off. A worker that is running in loop mode takes its entries out of the merge queue first, " +
        "so do not restart it for a few minutes. A worker that starts later cannot do that: with workers " +
        "that run once, set mode: shadow first and let one run until the entries are gone, then set off",
    }));
}

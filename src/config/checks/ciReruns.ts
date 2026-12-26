import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * One note per GitHub forge that has a repository with a merge queue while
 * re-runs are not allowed: it explains why Hail never runs failed checks again.
 *
 * A note and not a warning, because off is the default on purpose.
 */
export function ciRerunNotes(config: HailConfig): ConfigIssue[] {
  const wanting = new Set(
    Object.values(config.repos)
      .filter(
        ({ mode, merge, checks }) =>
          mode !== "off" && merge.mode === "queue" && checks.rerun.infrastructure > 0,
      )
      .map(({ forge }) => forge),
  );
  return Object.entries(config.forges)
    .filter(([id, forge]) => wanting.has(id) && forge.kind === "github" && !forge.allow_ci_reruns)
    .map(([id]) => ({
      path: formatPath(["forges", id, "allow_ci_reruns"]),
      message:
        "is off, so checks that fail in a merge queue for a reason outside the code are not run again; " +
        "Hail tells a person instead. Turning it on needs the GitHub permission Actions: write, " +
        "which also allows cancelling and deleting runs and disabling workflows",
    }));
}

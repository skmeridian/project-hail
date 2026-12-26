import { formatPath, type ConfigIssue } from "../errors.js";
import { routeRepo } from "../resolve.js";
import type { HailConfig } from "../types.js";

/**
 * The served repositories, by slug, whose fixes are pushed without any test:
 * `fix.verify_checks` is on, so it reads as if they were checked, but
 * `checks.commands` names nothing to run. Turning `fix.verify_checks` off is
 * the explicit way to accept that.
 *
 * The one answer for `hail config check` and for the start of a worker, so
 * that the two cannot disagree.
 */
export function uncheckedFixRepos(config: HailConfig): string[] {
  return Object.entries(config.repos)
    .filter(([slug]) => routeRepo(config, slug) !== "drop")
    .filter(([, { fix, checks }]) => fix.enabled && fix.verify_checks && !checks.commands.length)
    .map(([slug]) => slug);
}

/** One warning per repository of {@link uncheckedFixRepos}. */
export function uncheckedFixWarnings(config: HailConfig): ConfigIssue[] {
  return uncheckedFixRepos(config).map((slug) => ({
    path: formatPath(["repos", slug, "checks", "commands"]),
    message:
      "is empty, so a fix is pushed without any test, although fix.verify_checks is on. " +
      "Configure the commands that must pass, or set fix.verify_checks to false to accept this",
  }));
}

/** One note per repository that accepts pushes without a check (`fix.verify_checks: false`). */
export function fixCheckNotes(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos)
    .filter((repo) => repo.mode !== "off" && repo.fix.enabled && !repo.fix.verify_checks)
    .map((repo) => ({
      path: formatPath(["repos", repo.slug, "fix", "verify_checks"]),
      message:
        "is false, so Hail runs nothing before it pushes a fix; " +
        "the checks of the code host and the next review are the first to look at it",
    }));
}

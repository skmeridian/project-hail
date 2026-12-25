import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/** The repositories whose fixes Hail makes and could push. */
const fixed = (config: HailConfig): HailConfig["repos"][string][] =>
  Object.values(config.repos).filter((repo) => repo.mode !== "off" && repo.fix.enabled);

/**
 * One warning per repository whose fixes are pushed without any test:
 * `fix.verify_checks` is on, so it reads as if they were checked, but
 * `checks.commands` names nothing to run. Turning `fix.verify_checks` off is
 * the explicit way to accept that, and only a note.
 */
export function uncheckedFixWarnings(config: HailConfig): ConfigIssue[] {
  return fixed(config)
    .filter((repo) => repo.fix.verify_checks && repo.checks.commands.length === 0)
    .map((repo) => ({
      path: formatPath(["repos", repo.slug, "checks", "commands"]),
      message:
        "is empty, so a fix is pushed without any test, although fix.verify_checks is on. " +
        "Configure the commands that must pass, or set fix.verify_checks to false to accept this",
    }));
}

/** One note per repository that accepts pushes without a check (`fix.verify_checks: false`). */
export function fixCheckNotes(config: HailConfig): ConfigIssue[] {
  return fixed(config)
    .filter((repo) => !repo.fix.verify_checks)
    .map((repo) => ({
      path: formatPath(["repos", repo.slug, "fix", "verify_checks"]),
      message:
        "is false, so Hail runs nothing before it pushes a fix; " +
        "the checks of the code host and the next review are the first to look at it",
    }));
}

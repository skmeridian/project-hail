import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * One warning per required check that is written as a name alone.
 *
 * Anything able to post a status could report such a check, so the gate
 * never accepts a result for it, and no pull request of the repository is
 * merged. `hail config check` and the start of a worker both say so.
 */
export function unboundCheckWarnings(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos).flatMap((repo) =>
    repo.mode === "off"
      ? []
      : repo.checks.required.flatMap((check, index) =>
          typeof check !== "string"
            ? []
            : [
                {
                  path: formatPath(["repos", repo.slug, "checks", "required", index]),
                  message:
                    `names the check ${JSON.stringify(check)} without the app that must report it, so no result ` +
                    "is ever accepted for it and every merge is blocked. Write it as { name, source }",
                },
              ],
        ),
  );
}

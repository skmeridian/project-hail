import { formatPath, type ConfigIssue } from "../errors.js";
import { CHECK_SOURCE_ID } from "../schema/policy.js";
import type { HailConfig } from "../types.js";

/** The producer ids the code hosts report. One of them reports a branch policy as `policy:<id>`. */
const isProducerId = (source: string): boolean =>
  CHECK_SOURCE_ID.test(source) || /^policy:[0-9]+$/u.test(source);

const NEVER = "so no result is ever accepted for it";

/**
 * One warning per required check that no result can satisfy, because it is
 * written as a name alone or because its `source` is not a producer's id.
 *
 * Anything able to post a status can choose its name, so the gate accepts a
 * result only from the id that is configured. Such a check blocks every merge
 * of the repository. `hail config check` and the start of a worker say so.
 */
export function unboundCheckWarnings(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos).flatMap((repo) => {
    if (repo.mode === "off") return [];
    return repo.checks.required.flatMap((check, index): ConfigIssue[] => {
      const path = formatPath(["repos", repo.slug, "checks", "required", index]);
      if (typeof check === "string") {
        const message =
          `names the check ${JSON.stringify(check)} without the app that must report it, ${NEVER} ` +
          "and every merge is blocked. Write it as { name, source }";
        return [{ path, message }];
      }
      if (isProducerId(check.source)) return [];
      const message =
        `binds the check ${JSON.stringify(check.name)} to a source that is not an id, ${NEVER} ` +
        "and every merge is blocked. Write the source as app:<id>, app:<id>:workflow:<path> or user:<id>";
      return [{ path, message }];
    });
  });
}

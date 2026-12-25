import { formatPath, type ConfigIssue } from "../errors.js";
import { routeRepo } from "../resolve.js";
import type { HailConfig } from "../types.js";

const BLOCKS =
  "is empty. The merge gate does not take a commit without any required check for a tested one, so ";
const WAY_OUT =
  "Name the checks that must be green as { name, source }, or set checks.allow_no_checks to true to accept merges without one";

/**
 * What to say about each served repository that names no required check.
 *
 * A warning where the configuration alone decides it: with
 * `checks.use_branch_protection: false` nothing else can require a check, so
 * no pull request ever gets through the gate. A note where the rules of the
 * branch on the code host may require one, which cannot be seen from here.
 */
export function noRequiredCheckFindings(config: HailConfig): {
  readonly warnings: ConfigIssue[];
  readonly notes: ConfigIssue[];
} {
  const warnings: ConfigIssue[] = [];
  const notes: ConfigIssue[] = [];
  for (const [slug, { checks }] of Object.entries(config.repos)) {
    if (routeRepo(config, slug) === "drop") continue;
    if (checks.required.length > 0 || checks.allow_no_checks) continue;
    const path = formatPath(["repos", slug, "checks", "required"]);
    if (checks.use_branch_protection) {
      notes.push({
        path,
        message: `${BLOCKS}only a check that the code host itself requires for the branch can let a pull request through; without one, none is ever merged, and shadow mode never says "would merge". ${WAY_OUT}`,
      });
    } else {
      warnings.push({
        path,
        message: `${BLOCKS}with checks.use_branch_protection false no pull request ever gets through. ${WAY_OUT}`,
      });
    }
  }
  return { warnings, notes };
}

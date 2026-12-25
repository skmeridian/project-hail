import { formatPath, type ConfigIssue } from "../errors.js";
import type { HailConfig } from "../types.js";

/**
 * One note per repository that has a fixer and no `checks.claim_tests`: Hail
 * then has nothing to run the test of a claimed fix with.
 *
 * A note and not a warning, because the loop works without it: a merge
 * depends on the required reviews of the new commit and not on the claim.
 */
export function claimTestNotes(config: HailConfig): ConfigIssue[] {
  return Object.values(config.repos)
    .filter(
      (repo) => repo.mode !== "off" && repo.fix.enabled && repo.checks.claim_tests.length === 0,
    )
    .map((repo) => ({
      path: formatPath(["repos", repo.slug, "checks", "claim_tests"]),
      message:
        "is empty, so Hail runs no test to check a claimed fix and reports each one as unproven. " +
        "This does not stop a merge: the required reviews of the new commit decide. " +
        "A resolved review thread of a person or an external reviewer still needs a reply from a trusted account. " +
        "examples/full.yaml shows the setting",
    }));
}

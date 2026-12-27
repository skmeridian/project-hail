import { formatPath, type ConfigIssue } from "../errors.js";
import { reviewStagesOf } from "../reviewStages.js";
import type { HailConfig, RepoConfig } from "../types.js";

/** Another program merges on Hail's check, and an external reviewer opens threads it may wait for. */
const waitsForThreads = (repo: RepoConfig): boolean =>
  repo.checks.publish.enabled &&
  repo.checks.publish.clear !== undefined &&
  repo.merge.mode === "manual" &&
  reviewStagesOf(repo).external !== "off";

function found(config: HailConfig, waits: boolean, message: string): ConfigIssue[] {
  return Object.values(config.repos)
    .filter(
      (repo) =>
        repo.mode !== "off" &&
        repo.fix.enabled &&
        repo.checks.claim_tests.length === 0 &&
        waitsForThreads(repo) === waits,
    )
    .map((repo) => ({ path: formatPath(["repos", repo.slug, "checks", "claim_tests"]), message }));
}

/**
 * One note per repository that has a fixer and no `checks.claim_tests`: Hail
 * then has nothing to run the test of a claimed fix with.
 *
 * A note and not a warning, because the loop works without it: a merge
 * depends on the required reviews of the new commit and not on the claim.
 * {@link claimTestWarnings} has the one case where that is not so.
 */
export const claimTestNotes = (config: HailConfig): ConfigIssue[] =>
  found(
    config,
    false,
    "is empty, so Hail runs no test to check a claimed fix and reports each one as unproven. " +
      "This does not stop a merge: the required reviews of the new commit decide. " +
      "A resolved review thread of a person or an external reviewer still needs a reply from a trusted account. " +
      "examples/full.yaml shows the setting",
  );

/** With another merger and an external reviewer, the empty setting can hold every pull request with a finding. */
export const claimTestWarnings = (config: HailConfig): ConfigIssue[] =>
  found(
    config,
    true,
    "is empty, so Hail cannot prove a fix and closes no thread of the external reviewer after one. " +
      "A program that merges on checks.publish.clear and waits for open threads then waits until a person closes each one. " +
      "examples/full.yaml shows the setting",
  );

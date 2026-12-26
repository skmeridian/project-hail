import type { RepoConfig } from "../../config/types.js";
import type { PushPolicy } from "../../workspace/policy.js";
import { SIZE_CEILING } from "../../pipeline/limits/size.js";
import { toLoopLimits } from "./limits.js";

/** The largest file a fix may add or change. The configuration has no key for it. */
export const MAX_FIX_FILE_BYTES = 1024 * 1024;

/**
 * Maps a repository's `fix` and `limits` settings onto the policy the host
 * applies before every push.
 *
 * Invariant: with nothing configured, a fix that touches what runs the
 * tests, or changes what an existing test expects, is not pushed. Only the
 * operator's `fix.allow` lifts that, and never for a deleted or disabled test.
 *
 * The configured size of a fix is not here: the loop governor judges it before
 * the push, with its action and its extensions. The policy holds the hard
 * ceiling, which nothing lifts.
 */
export function toPushPolicy(repo: RepoConfig): PushPolicy {
  const { fix } = repo;
  const { size } = toLoopLimits(repo);
  return {
    protectedPaths: fix.protected_paths,
    testPaths: fix.test_paths,
    harnessPaths: fix.allow.includes("harness-changes") ? [] : fix.harness_paths,
    mayChangeTests: fix.allow.includes("test-changes"),
    mayChangeTestHelpers: fix.allow.includes("test-helpers"),
    lockfiles: size.lockfiles,
    maxFiles: size.pr.maxFiles.max,
    maxFileBytes: MAX_FIX_FILE_BYTES,
    maxChangedLines: SIZE_CEILING["fix.max_changed_lines_per_round"],
  };
}

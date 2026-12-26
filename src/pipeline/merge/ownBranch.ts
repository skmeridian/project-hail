/** Whether the head branch of a pull request is its own, or one that others work from. */
import { matchesAny } from "../checks/glob.js";
import type { MergeConfig } from "./types.js";

/** The branches an operator names as more than the branch of one pull request (`merge`). */
export type NamedBranches = Pick<MergeConfig, "baseBranches" | "protectedBranches">;

/** Why a head branch is not the pull request's own. */
export type SharedBranch =
  "is-base-branch" | "listed-base-branch" | "protected-branch" | "is-default-branch";

/**
 * Why the head branch is more than the branch of this one pull request, or
 * null when it is not. Hail pushes nothing to such a branch and never deletes
 * it: a pull request from `main` to `release` would else change `main` itself.
 *
 * Invariant: one rule for every push and for the deletion after a merge.
 * Names in `baseBranches` are exact, those in `protectedBranches` may be globs.
 *
 * @param isDefault whether it is the repository's default branch, read now
 */
export function sharedBranch(
  pr: { readonly headBranch: string; readonly baseBranch: string },
  isDefault: boolean,
  { baseBranches, protectedBranches }: NamedBranches,
): SharedBranch | null {
  if (pr.headBranch === pr.baseBranch) return "is-base-branch";
  if (baseBranches.includes(pr.headBranch)) return "listed-base-branch";
  if (matchesAny(protectedBranches, pr.headBranch)) return "protected-branch";
  return isDefault ? "is-default-branch" : null;
}

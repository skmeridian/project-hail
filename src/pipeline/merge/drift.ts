import type { MergeStrategy, SyncPolicy } from "./types.js";

/**
 * What to do about a head that may lack commits from its base.
 *
 * - `proceed`: nothing to do.
 * - `update-branch`: merge the base into the head. Always a merge: Hail never
 *   rebases and never force-pushes a pull request branch.
 * - `leave`: the head is behind, but this is not the point at which Hail
 *   updates branches.
 * - `require-human`: a person must update the branch.
 * - `unknown`: whether the head is behind could not be established.
 */
export type BaseDriftDecision =
  | { readonly kind: "proceed" }
  | { readonly kind: "update-branch"; readonly method: "merge" }
  | { readonly kind: "leave" }
  | { readonly kind: "require-human"; readonly reason: "policy-require-human" | "policy-never" }
  | { readonly kind: "unknown" };

/** What {@link decideBaseDrift} decides from. */
export interface BaseDriftInput {
  /** Whether the head lacks base commits; undefined when that is not known. */
  readonly behindBase: boolean | undefined;
  /** Whether the base uses a merge queue, which tests a pull request on top of the latest base itself. */
  readonly baseHasQueue?: boolean;
  readonly policy: SyncPolicy;
  readonly requireUpToDate: boolean;
  readonly strategy: MergeStrategy;
  /**
   * Where the question is asked. Only the review/gate point may update a
   * branch; anywhere else (a base push, a tick, a reconcile) must leave it.
   */
  readonly at: "gate" | "elsewhere";
}

/**
 * Decides whether a head must be brought up to date with its base.
 *
 * Invariants:
 * - A branch is updated only when being up to date is actually needed (by
 *   policy, or because the strategy is `fast-forward`) and only at the gate.
 *   Updating on every base push would void the review each time and two busy
 *   pull requests would keep invalidating each other.
 * - The update is a merge of the base into the head, never a rebase.
 * - With a merge queue on the base, being behind asks for nothing, in the
 *   queue or before it: an update would cost the review and gain nothing.
 * - "Not known" is never read as "up to date".
 */
export function decideBaseDrift(input: BaseDriftInput): BaseDriftDecision {
  const needed = input.requireUpToDate || input.strategy === "fast-forward";
  if (!needed) return { kind: "proceed" };
  if (input.baseHasQueue === true) return { kind: "proceed" };
  if (input.behindBase === undefined) return { kind: "unknown" };
  if (!input.behindBase) return { kind: "proceed" };
  switch (input.policy) {
    case "merge-base":
      return input.at === "gate" ? { kind: "update-branch", method: "merge" } : { kind: "leave" };
    case "require-human":
      return { kind: "require-human", reason: "policy-require-human" };
    case "never":
      return { kind: "require-human", reason: "policy-never" };
  }
}

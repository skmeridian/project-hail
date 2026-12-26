/** What bringing a branch up to date with its base needs from outside: a checkout only the host works in. */
import type { FixPushOutcome } from "./fixPorts.js";
import type { CheckoutRequest } from "./ports.js";

/**
 * What merging the base did. `baseSha` is the tip of the base branch that was
 * fetched. After `conflict` the checkout is back at the head it started from.
 */
export type BaseMergeOutcome =
  | { readonly kind: "up-to-date"; readonly baseSha: string }
  | { readonly kind: "merged"; readonly baseSha: string; readonly head: string }
  | { readonly kind: "conflict"; readonly baseSha: string };

/** A checkout for merging the base branch. No agent ever runs in it. */
export interface SyncCheckout {
  /** Fetches the base branch and merges it: one merge commit, never a rebase. */
  mergeBase(): Promise<BaseMergeOutcome>;
  /**
   * Pushes the merge commit `mergeBase` made, and no other, without force and
   * guarded by the starting head. The push policy judges only what the commit
   * changes beyond git's own merge. `dry-run` and `send` mean what they mean
   * in `FixCheckout.push`.
   *
   * @throws when `mergeBase` made no commit.
   */
  push(mode: "send" | "dry-run"): Promise<FixPushOutcome>;
  /** Idempotent; never throws. */
  release(): Promise<void>;
}

/** A checkout could not be made because the head is another commit; null when the branch is gone. */
export interface HeadElsewhere {
  readonly movedTo: string | null;
}

/** The members of the agent-step ports that a branch update uses. */
export interface SyncStepPorts {
  acquire(request: Omit<CheckoutRequest, "profile">): Promise<SyncCheckout | HeadElsewhere>;
}

/**
 * What bringing a branch up to date with its base needs from outside: the
 * sync settings of a repository, and a checkout only the host works in.
 */
import type { RepoRef } from "../../forge/types.js";
import type { ConflictTries } from "../limits/conflictTries.js";
import type { SyncPolicy } from "../merge/types.js";
import type { CheckRun, FixPushOutcome } from "./fixPorts.js";
import type { CheckoutRequest, RoleSettings } from "./ports.js";

/** The sync settings of a repository (`sync` in the configuration). */
export interface SyncSettings {
  readonly policy: SyncPolicy;
  /** The branch must contain the tip of its base before a merge. */
  readonly requireUpToDate: boolean;
  /** How often one head is looked at without an update before a person is told. */
  readonly maxAttempts: number;
  /** The delay between those looks. */
  readonly backoffMs: number;
}

/**
 * What merging the base did. `baseSha` is the tip of the base branch that was
 * fetched. After `conflict` the checkout is back at the head it started from.
 */
export type BaseMergeOutcome =
  | { readonly kind: "up-to-date"; readonly baseSha: string }
  | { readonly kind: "merged"; readonly baseSha: string; readonly head: string }
  | { readonly kind: "conflict"; readonly baseSha: string };

/** A conflicted merge, laid out in the checkout. Paths, texts and messages are untrusted. */
export interface LaidOutConflict {
  /** `text` is what git left: both sides between its markers, or a file without any; null when it is not text. */
  readonly files: readonly {
    readonly path: string;
    readonly text: string | null;
    /** The name where the two sides parted, when git finds that a side renamed the file. */
    readonly renamedFrom?: string;
    /** The commit that brought the base's side in, when it was found in time. */
    readonly broughtBy?: string;
  }[];
  /** Lockfiles the host regenerates with a command: nobody merges them by hand. */
  readonly lockfiles: readonly string[];
  /** Those of them that no command rebuilds. */
  readonly withoutCommand: readonly string[];
  /** Git's own account of each conflict. */
  readonly account: readonly string[];
}

/** A checkout for merging the base branch. No agent ever runs in it. */
export interface SyncCheckout {
  /**
   * Fetches the base branch and merges it: one merge commit, never a rebase.
   * `signal` ends it, with the operator's command that rebuilds a lockfile.
   */
  mergeBase(signal: AbortSignal): Promise<BaseMergeOutcome>;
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
  /** Null when the repository is not configured (nothing is done). */
  settingsFor(repo: RepoRef): SyncSettings | null;
  acquire(request: Omit<CheckoutRequest, "profile">): Promise<SyncCheckout | HeadElsewhere>;
}

/** Why the host makes no commit of what an agent left. */
export type UnresolvedReason = "markers-left" | "outside-conflict" | "not-text" | "lockfile";

/** What the host made of the files an agent left. `untouched` are the conflicted files that are still what git left. */
export type ConcludedMerge =
  | { readonly kind: "merged"; readonly head: string; readonly untouched: readonly string[] }
  | { readonly kind: "unresolved"; readonly reasons: readonly UnresolvedReason[] };

/** A checkout in which an agent may settle a conflict. It holds no credential. */
export interface ConflictCheckout extends SyncCheckout {
  readonly cwd: string;
  readonly scratchDir: string;
  /** The ledger's row of this checkout. */
  readonly workspaceId: string;
  /** Lays the conflict `mergeBase` met out in the files. */
  openConflict(): Promise<LaidOutConflict>;
  /**
   * Makes the merge commit from the files. After it `push` pushes that commit
   * and no other. `signal` as in `mergeBase`.
   */
  conclude(signal: AbortSignal): Promise<ConcludedMerge>;
  /**
   * Runs the configured checks on a clean copy of the commit `conclude` made.
   * Only a command that fails is run on the merged commit of the base branch
   * too, so "without the fix" in the answer means "on the base branch".
   * `signal` ends the commands.
   */
  runChecks(commit: string, signal: AbortSignal): Promise<CheckRun>;
  /**
   * Keeps what the agent wrote, for a person: the difference between git's own
   * merge, with both sides between the conflict markers, and the commit
   * `conclude` made. Only after a dry run accepted that commit, because the
   * push policy has then looked for secrets in it. A patch that cannot be made
   * or stored never stops the step.
   */
  keepSettled(): Promise<"kept" | "too-large" | "failed">;
  /** Idempotent; never throws. With `processLeft`, a process may still run in it. */
  release(options?: { readonly processLeft?: boolean }): Promise<void>;
}

/** What settling a conflict needs beyond the ports of an update. */
export interface ResolvePorts {
  /** Null when the configuration leaves conflicts to a person. */
  resolverFor(repo: RepoRef): {
    readonly role: RoleSettings;
    /** Whether only a person may change this path (`fix.protected_paths`). */
    isProtected(path: string): boolean;
  } | null;
  readonly tries: ConflictTries;
  acquire(request: Omit<CheckoutRequest, "profile">): Promise<ConflictCheckout | HeadElsewhere>;
}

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
  /** The role that resolves a real conflict; null when a person does. */
  readonly resolver: RoleSettings | null;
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
  /** `text` holds both sides between git's markers; null when it is not text. */
  readonly files: readonly {
    readonly path: string;
    readonly text: string | null;
    /** The file's name before, when git finds that one of the sides renamed it. */
    readonly renamedFrom?: string;
    /** The newest commit of the base branch that touched the file since the two sides parted. */
    readonly broughtBy?: string;
  }[];
  /** Conflicted files the host regenerates with a command: nobody merges them by hand. */
  readonly lockfiles: readonly string[];
  /** False: the host has no command for one of `lockfiles`. */
  readonly regenerates: boolean;
  /** Git's own account of each conflict. */
  readonly messages: string;
}

/** Why the files a resolver left could not become a merge commit. */
export type UnresolvedReason = "markers-left" | "outside-conflict" | "not-text" | "lockfile";

/** What concluding a conflicted merge did. After `unresolved` there is no commit. */
export type ConcludedMerge =
  | { readonly kind: "merged"; readonly head: string }
  | { readonly kind: "unresolved"; readonly reasons: readonly UnresolvedReason[] };

/** A checkout for merging the base branch. An agent runs in it only between `openConflict` and `conclude`. */
export interface SyncCheckout {
  /** Fetches the base branch and merges it: one merge commit, never a rebase. */
  mergeBase(): Promise<BaseMergeOutcome>;
  /** The working directory and the scratch directory for an agent. */
  readonly cwd: string;
  readonly scratchDir: string;
  /** After `conflict`: lays the merge out in the working tree. */
  openConflict(): Promise<LaidOutConflict>;
  /**
   * Makes the one merge commit from what the files hold now, as the host.
   * Refused when a conflict marker is left or a file that did not conflict
   * was changed. Commits an agent made itself are not used.
   */
  conclude(): Promise<ConcludedMerge>;
  /** Runs the configured checks on the merge commit `conclude` made, as `FixCheckout.runChecks` does. */
  runChecks(commit: string): Promise<CheckRun>;
  /**
   * Pushes the merge commit without force, guarded by the starting head. The
   * push policy judges only what the commit changes beyond git's own merge.
   * After `conclude` nothing but the commit it made is pushed.
   * `dry-run` and `send` mean what they mean in `FixCheckout.push`.
   */
  push(mode: "send" | "dry-run"): Promise<FixPushOutcome>;
  /** Idempotent; never throws. */
  release(): Promise<void>;
}

/** A checkout could not be made because the head is another commit; null when the branch is gone. */
export interface HeadElsewhere {
  readonly movedTo: string | null;
}

/** The sync members of the agent-step ports. */
export interface SyncStepPorts {
  /** Null when the repository is not configured (nothing is done). */
  settingsFor(repo: RepoRef): SyncSettings | null;
  /** The record of a model's attempts at conflicts. The loop governor reads it. */
  readonly tries: Pick<ConflictTries, "started" | "settled" | "returned">;
  acquire(request: Omit<CheckoutRequest, "profile">): Promise<SyncCheckout | HeadElsewhere>;
}

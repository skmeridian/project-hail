/**
 * What bringing a branch up to date with its base needs from outside: the
 * sync settings of a repository, and a checkout only the host works in.
 */
import type { RepoRef } from "../../forge/types.js";
import type { SyncPolicy } from "../merge/types.js";
import type { FixPushOutcome } from "./fixPorts.js";
import type { ConflictFile, ConflictTry } from "./deps.js";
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
  readonly files: readonly { readonly path: string; readonly text: string | null }[];
  /** Conflicted files the host regenerates with a command: nobody merges them by hand. */
  readonly lockfiles: readonly string[];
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
  /** False: the host has no way to rebuild a conflicted lockfile. */
  readonly regenerates: boolean;
  /** After `conflict`: lays the merge out in the working tree. */
  openConflict(): Promise<LaidOutConflict>;
  /**
   * Makes the one merge commit from what the files hold now, as the host.
   * Refused when a conflict marker is left or a file that did not conflict
   * was changed. Commits an agent made itself are not used.
   */
  conclude(): Promise<ConcludedMerge>;
  /**
   * Pushes the merge commit without force, guarded by the starting head. The
   * push policy judges only what the commit changes beyond git's own merge.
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

/** One try of a model at the conflict of two commits. */
export interface ConflictAttempt {
  readonly threadKey: string;
  /** The head the base branch is merged into. */
  readonly headSha: string;
  readonly baseSha: string;
}

/**
 * The tries a model had at the conflicts of a pull request, per file. The
 * loop governor reads them and is the only one that judges them.
 */
export interface ConflictTries {
  /**
   * Counts one try, for the pull request and for every file. Called before
   * the model starts, so a crash cannot lose it.
   *
   * @throws when another try was counted since the governor answered.
   */
  started(
    attempt: ConflictAttempt & {
      readonly files: readonly ConflictFile[];
      readonly conflictTry: ConflictTry;
    },
  ): Promise<void>;
  /**
   * The code host has `madeHead`, the merge of the two commits, as the head:
   * the tries of its files are given back. Harmless when called again.
   */
  settled(attempt: ConflictAttempt & { readonly madeHead: string }): Promise<void>;
}

/** The sync members of the agent-step ports. */
export interface SyncStepPorts {
  /** Null when the repository is not configured (nothing is done). */
  settingsFor(repo: RepoRef): SyncSettings | null;
  readonly tries: ConflictTries;
  acquire(request: Omit<CheckoutRequest, "profile">): Promise<SyncCheckout | HeadElsewhere>;
}

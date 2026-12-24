/**
 * Workspace contracts: how a handler gets a checkout of a pull request head
 * and what it may rely on.
 *
 * The rules these types encode:
 *
 * - A workspace lives for one job by default. It is registered in the
 *   resource ledger before its directory exists and removed when the job
 *   ends, on success and on failure.
 * - A workspace is always at the exact commit the job names. A head that
 *   moved is an error, never a silent substitution.
 * - Credentials reach `git` only through the child environment. They are
 *   never part of a URL, an argument, a config file or a log line.
 *
 * This module depends on `src/core` (types), `src/forge` (types) and
 * `src/util`.
 */
import type { ClassifiedError, ResourceOwner } from "../core/types.js";
import type { GitCredentials, RepoRef, Sha } from "../forge/types.js";

export type { CommitIdentity, GitAuth } from "./git.js";

/**
 * How long a workspace lives. `ephemeral` (the default) means one job:
 * created at claim, removed when the job ends. `per-thread` keeps one
 * checkout per pull request between jobs and is an explicit opt-in with a
 * time-to-live, after which the janitor removes it.
 */
export type WorkspacePolicy =
  { readonly mode: "ephemeral" } | { readonly mode: "per-thread"; readonly ttlMs: number };

/** Settings for the shared object cache: one bare mirror per repository. */
export interface CachePolicy {
  /** When false every workspace is fetched straight from the remote. */
  readonly enabled: boolean;
  /** A mirror fetched more recently than this is used without another fetch. */
  readonly maxAgeMs: number;
  /** A mirror unused for this long expires in the ledger and is removed by the janitor. */
  readonly ttlMs: number;
}

/** Upper bounds for the shared object cache, enforced by `prune`. */
export interface CacheLimits {
  /** Keep at most this many mirrors. */
  readonly maxEntries?: number;
  /** Keep at most this many bytes in total. */
  readonly maxBytes?: number;
}

/** What a job asks for: one repository at one exact commit. */
export interface WorkspaceRequest {
  readonly repo: RepoRef;
  /** The thread the work belongs to. */
  readonly threadKey: string;
  /** Who owns the workspace in the ledger: the job, for an ephemeral workspace. */
  readonly owner: ResourceOwner;
  /** HTTPS clone URL with no credentials in it. */
  readonly remoteUrl: string;
  /** Host-only credentials for the remote. Omitted for a public or local remote. */
  readonly credentials?: GitCredentials;
  /** The pull request's head branch. Untrusted; validated before use. */
  readonly branch: string;
  /** The commit the job is about. The workspace is at this commit or the request fails. */
  readonly headSha: Sha;
  /**
   * The ref to fetch for the head when it is not the branch itself, such as
   * the forge's pull request ref for a head that lives in a fork.
   */
  readonly headRef?: string | null;
  /** Aborted on shutdown, supersede or lease loss. */
  readonly signal?: AbortSignal;
}

/** A prepared checkout. */
export interface Workspace {
  /** The working tree: the directory an agent runs in. */
  readonly path: string;
  /** The directory registered in the ledger. It holds the working tree and host-only scratch files. */
  readonly container: string;
  /**
   * A home directory for child processes of this job, inside the container.
   * Pointing a child's home and cache variables here keeps everything it
   * writes within the registered resource, so it is removed with the job.
   */
  readonly homeDir: string;
  /** A temporary directory for child processes of this job, inside the container. */
  readonly tempDir: string;
  readonly repo: RepoRef;
  readonly threadKey: string;
  readonly branch: string;
  /** The commit that was checked out and verified. */
  readonly headSha: Sha;
  readonly remoteUrl: string;
  /** The ledger row for the container. */
  readonly resourceId: string;
  /** True when an existing per-thread checkout was reused. */
  readonly reused: boolean;
  /** True when the objects came from the shared mirror rather than a full fetch. */
  readonly fromCache: boolean;
}

/** A workspace and the duty to give it back. */
export interface WorkspaceLease {
  readonly workspace: Workspace;
  /**
   * Gives the workspace back. An ephemeral workspace is removed and its
   * ledger row released; a per-thread workspace is kept and unlocked.
   * Idempotent, and it never throws: a removal that fails is logged and left
   * to the janitor, so cleanup cannot hide the job's own result.
   */
  release(): Promise<void>;
}

/**
 * The only way to get a workspace. Implementations register the workspace in
 * the resource ledger before creating anything on disk.
 */
export interface WorkspaceManager {
  /** Prepares a workspace. The caller must call `release` in a `finally`. */
  acquire(request: WorkspaceRequest): Promise<WorkspaceLease>;
  /** Prepares a workspace, runs `fn`, and releases the workspace whether `fn` resolved or threw. */
  withWorkspace<T>(request: WorkspaceRequest, fn: (workspace: Workspace) => Promise<T>): Promise<T>;
}

/**
 * The remote's head is not the commit the job names. A review binds to a
 * commit, so the job must not run against whatever is there instead. Newer
 * work for the new head is already on its way, hence `superseded`.
 */
export class HeadMovedError extends Error implements ClassifiedError {
  readonly retryClass = "superseded" as const;
  readonly expected: Sha;
  /** What the remote had, or null when the ref was missing. */
  readonly actual: Sha | null;
  constructor(expected: Sha, actual: Sha | null) {
    super("the pull request head is not the commit this job was created for");
    this.name = "HeadMovedError";
    this.expected = expected;
    this.actual = actual;
  }
}

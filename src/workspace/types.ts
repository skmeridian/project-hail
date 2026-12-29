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
import type { CodeHost, GitCredentials, PushCredentials, RepoRef, Sha } from "../forge/types.js";

import type { GitAuth } from "./git.js";
import type { PushViolation } from "./policy.js";
import type { RemoteRefusal } from "./remoteRefusal.js";

export type { CommitIdentity, GitAuth } from "./git.js";
export type {
  AnchorOrigin,
  CarryDecision,
  CarryFacts,
  CarryHop,
  CarryOptions,
  CarryRefusal,
} from "./carry.js";
export type {
  LineRef,
  LockfileRule,
  PushedFile,
  PushFacts,
  PushPolicy,
  PushRule,
  PushViolation,
  SecretHit,
} from "./policy.js";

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
  /**
   * True: `headSha` may also be an earlier commit of the fetched ref. For work
   * that began at a branch's tip and goes on after the branch has moved.
   */
  readonly orAncestor?: boolean;
  /**
   * When the janitor may remove an ephemeral workspace whatever its owner's
   * state. Required in effect for an owner without a lease (`thread`,
   * `host`): nothing else would ever end what a crash left behind.
   */
  readonly expiresAt?: Date;
  /** Aborted on shutdown, supersede or lease loss. */
  readonly signal?: AbortSignal;
}

/** A prepared checkout. */
export interface Workspace {
  /**
   * The working tree: the directory an agent runs in. It holds a throwaway
   * repository of its own (`.git`) so the agent can commit; the host never
   * opens that repository with git.
   */
  readonly path: string;
  /**
   * The host's git directory, outside the working tree. Every host git call
   * names it explicitly, so configuration, hooks, filters or merge drivers
   * an agent writes into its own repository are never read by host git.
   */
  readonly gitDir: string;
  /**
   * A digest of the host git directory's configuration, hooks and
   * attributes, taken when the workspace was prepared. It is checked before
   * every host git operation; a mismatch means the directory is not trusted.
   */
  readonly gitDirSeal: string;
  /**
   * Everything an agent may write: the working tree, `homeDir` and
   * `tempDir`. A runner that can confine an agent confines it to this
   * directory; nothing the host relies on is inside it.
   */
  readonly agentDir: string;
  /**
   * The host's half of the workspace: its git directory and scratch space.
   * It is under the host root, a separate configured directory outside the
   * work root, has its own ledger row, is never handed to an agent, and is
   * the working directory of every host git call.
   */
  readonly hostDir: string;
  /**
   * A home directory for child processes of this job, inside `agentDir`.
   * Pointing a child's home and cache variables here keeps everything it
   * writes within the registered resource, so it is removed with the job.
   */
  readonly homeDir: string;
  /** A temporary directory for child processes of this job, inside `agentDir`. */
  readonly tempDir: string;
  readonly repo: RepoRef;
  readonly threadKey: string;
  readonly branch: string;
  /** The commit that was checked out and verified. */
  readonly headSha: Sha;
  readonly remoteUrl: string;
  /**
   * The ledger row for `agentDir`. The row of every process that runs in the
   * workspace depends on it. The host's directory has a row of its own, on
   * which this one depends.
   */
  readonly resourceId: string;
  /** True when an existing per-thread checkout was reused. */
  readonly reused: boolean;
  /** True when the objects came from the shared mirror rather than a full fetch. */
  readonly fromCache: boolean;
}

/** What the user of a workspace knows when it gives the workspace back. */
export interface ReleaseOptions {
  /** A process that ran in it could not be ended and may still write there. */
  readonly processLeft?: boolean;
}

/** A workspace and the duty to give it back. */
export interface WorkspaceLease {
  readonly workspace: Workspace;
  /**
   * Gives the workspace back. An ephemeral workspace is removed and its
   * ledger row released; a per-thread workspace is kept and unlocked.
   * Idempotent, and it never throws: a removal that fails is logged and left
   * to the janitor, so cleanup cannot hide the job's own result.
   *
   * With `processLeft` nothing is removed and no later job gets this
   * workspace: the janitor takes it away once every process whose ledger row
   * depends on `resourceId` is gone. Only the first call counts.
   */
  release(options?: ReleaseOptions): Promise<void>;
}

/**
 * The only way to get a workspace. Implementations register the workspace in
 * the resource ledger before creating anything on disk.
 */
export interface WorkspaceManager {
  /** Prepares a workspace. The caller must call `release` in a `finally`. */
  acquire(request: WorkspaceRequest): Promise<WorkspaceLease>;
  /**
   * Prepares a workspace, runs `fn`, and releases the workspace whether `fn`
   * resolved or threw. `fn` calls `leave` when a process that ran in it could
   * not be ended ({@link ReleaseOptions.processLeft}).
   */
  withWorkspace<T>(
    request: WorkspaceRequest,
    fn: (workspace: Workspace, leave: () => void) => Promise<T>,
  ): Promise<T>;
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

// ---------------------------------------------------------------------------
// Host git operations
// ---------------------------------------------------------------------------

/** A lockfile: regenerated by a command or left to a person, never merged as text by an agent. */
export interface LockfileRegeneration {
  /** The lockfile's name, matched in any directory, or a glob pattern of its path. */
  readonly lockfile: string;
  /**
   * The command that rebuilds it, as an argument array. It must not run
   * repository scripts. Absent: nobody rebuilds it, and a person is asked.
   */
  readonly command?: readonly string[];
  /** How long the command may take. */
  readonly timeoutMs?: number;
}

/**
 * Has a lockfile of a merge rebuilt, and resolves with the id of the blob the
 * command wrote; null when there is none to take. The working tree is not
 * touched. Injected, because the command belongs to a package manager: it
 * must run through the process host with a starved environment, never with
 * host credentials.
 */
export type RegenerateLockfile = (job: {
  readonly workspace: Workspace;
  /** The tree of the merge so far, with a lockfile to start from. */
  readonly tree: Sha;
  /** The commit that is merged in. */
  readonly theirs: Sha;
  /** Repository path of the lockfile. */
  readonly lockfile: string;
  readonly rule: LockfileRegeneration;
}) => Promise<Sha | null>;

/** Options for a host merge. */
export interface MergeOptions {
  /** Without it, a lockfile conflict is reported instead of resolved. */
  readonly regenerate?: RegenerateLockfile;
  readonly signal?: AbortSignal;
}

/**
 * What a host merge did. On `conflict` the working tree is back where it
 * was: the host never leaves a half merge behind. `lockfilesOnly` tells the
 * caller no model is needed to resolve it.
 */
export type MergeOutcome =
  | { readonly kind: "up-to-date"; readonly theirs: Sha }
  | {
      readonly kind: "merged";
      readonly theirs: Sha;
      /** The new merge commit. */
      readonly head: Sha;
      /** Lockfiles rebuilt by their command. */
      readonly regenerated: readonly string[];
    }
  | {
      readonly kind: "conflict";
      readonly theirs: Sha;
      readonly conflictedPaths: readonly string[];
      readonly lockfilesOnly: boolean;
    };

/** A file git could not merge by itself. The path and the text are untrusted. */
export interface ConflictedFile {
  readonly path: string;
  /**
   * What git left in the working tree: both sides between conflict markers,
   * or one side without any marker when the other deleted the file. Null when
   * a side or the merged file is not text (binary, a link or a submodule):
   * nobody can combine it.
   */
  readonly text: string | null;
  /** The file's name where the two sides parted, when git finds that a side renamed it. */
  readonly renamedFrom?: string;
  /**
   * The newest commit on the base branch's own line since then that touched
   * the file, under any of its names. Absent when it was not found in time.
   */
  readonly broughtBy?: Sha;
}

/** A conflicted merge laid out in the working tree for somebody to settle. */
export interface OpenConflict {
  readonly files: readonly ConflictedFile[];
  /**
   * Lockfiles that conflict, or that both sides changed: also when their lines
   * merged, the result may fit neither manifest. The host regenerates them.
   */
  readonly lockfiles: readonly string[];
  /** Those of them that no command rebuilds: a person is asked. */
  readonly withoutCommand: readonly string[];
  /** Git's own account of each conflict, such as a file one side deleted. Untrusted: it names paths. */
  readonly account: readonly string[];
}

/** Why a conflicted merge could not be concluded. */
export type UnresolvedReason = "markers-left" | "outside-conflict" | "not-text" | "lockfile";

/**
 * What concluding a conflicted merge did. `merged`: one merge commit with
 * both parents is on the branch; `diff` is what it changes beyond git's own
 * merge. `unresolved`: no commit was made, and the merge is still open.
 */
export type ConcludeOutcome =
  | {
      readonly kind: "merged";
      readonly head: Sha;
      readonly diff: string;
      readonly regenerated: readonly string[];
      /**
       * Conflicts, lockfiles aside, that are still exactly what git left: files
       * without markers, such as one that only one side deleted. Nothing in the
       * tree shows that somebody chose. The caller must know the choice from
       * elsewhere, or treat the merge as not settled.
       */
      readonly untouched: readonly string[];
    }
  | { readonly kind: "unresolved"; readonly reasons: readonly UnresolvedReason[] };

/**
 * The remote to push to and the credential for it. The credential is
 * required, and it must be the very object `identity.pushCredentials` of
 * the guarded host returned for this repository while it was live: a fetch
 * credential, a copy and a hand-made object are refused, and so is a push
 * with no credential at all. The URL must carry no credentials of its own.
 */
export interface PushAuth extends GitAuth {
  readonly credentials: PushCredentials;
}

/** What {@link HostGit.checkPush} judges a push by. It names no credential, because nothing is sent. */
export type PushCheck = Omit<PushRequest, "auth"> & { readonly remoteUrl: string };

/** What the host needs to push a workspace's commits. */
export interface PushRequest {
  /**
   * The write-guarded host of the workspace's repository. The push is sent
   * only while that host's mode for the repository is `live`; a host that
   * was never wrapped by `guardWrites` is refused.
   */
  readonly host: CodeHost;
  /** Fresh credentials: a token issued at claim time may have expired by now. */
  readonly auth: PushAuth;
  /**
   * The remote head the push builds on. Defaults to the commit the workspace
   * was checked out at; set it after `mergeRemoteHead` brought in a newer one.
   */
  readonly expectedRemoteHead?: Sha;
  /**
   * The base commit the pushed commit merges in, as `mergeBase` returned it.
   * The push must then be exactly one merge commit with the expected remote
   * head and this commit as its parents, and the policy judges only what the
   * merge commit changes beyond git's own merge of the two: what the base
   * brings in was reviewed there and is nobody's change here.
   */
  readonly mergedBase?: Sha;
  /**
   * The commit the caller examined. When the agent's head is another one by
   * now, the push is refused (`commit-changed`).
   */
  readonly commit?: Sha;
  /**
   * Reads the tip of the base branch from the remote. With it, what the run
   * merged in from the base branch is not judged as the run's own change.
   */
  readonly baseTip?: () => Promise<Sha>;
  readonly signal?: AbortSignal;
}

/** See {@link HostGit.asOneCommit}. */
export interface OneCommitRequest {
  readonly base: Sha;
  readonly commit: Sha;
  readonly message: string;
}

/** A saved commit published to a branch that must not exist yet. */
export interface PushNewBranchRequest {
  readonly host: CodeHost;
  readonly auth: PushAuth;
  readonly branch: string;
  readonly base: Sha;
  readonly commit: Sha;
  readonly baseTip: () => Promise<Sha>;
  readonly signal?: AbortSignal;
}

/** Result of publishing a saved commit to a new branch. */
export type PushNewBranchOutcome =
  | { readonly kind: "pushed"; readonly head: Sha; readonly files: number }
  | { readonly kind: "shadowed"; readonly head: Sha; readonly files: number }
  | { readonly kind: "already"; readonly head: Sha }
  | { readonly kind: "branch-taken"; readonly head: Sha }
  | { readonly kind: "refused"; readonly violations: readonly PushViolation[] }
  | { readonly kind: "remote-refused"; readonly because: RemoteRefusal };

/**
 * What a push did. Only `pushed` means commits left the host, and it is
 * reported only after the remote was read back at the new head. `head-moved`
 * means someone else pushed first: the caller merges the remote head and
 * re-checks, or discards the run. `shadowed` means the repository is in
 * shadow mode: every check passed, `head` would have been pushed, nothing
 * was sent and the remote was not contacted. Never record it as a push.
 * `remote-refused` means the remote was asked and did not take the commit,
 * for a reason on a closed list; it was read back at the old head.
 * `refused` can also come from the last look at the remote: nothing is pushed to
 * its default branch, nor to any branch while it does not say which one that is.
 */
export type PushOutcome =
  | { readonly kind: "pushed"; readonly head: Sha; readonly files: number }
  | { readonly kind: "shadowed"; readonly head: Sha; readonly files: number }
  | { readonly kind: "nothing-to-push"; readonly head: Sha }
  | { readonly kind: "refused"; readonly violations: readonly PushViolation[] }
  | { readonly kind: "remote-refused"; readonly because: RemoteRefusal }
  | { readonly kind: "head-moved"; readonly remoteHead: Sha | null };

/**
 * One file at one commit, from a single read.
 * `text` is a regular file's text. `absent` is a commit that can be read and
 * has no such path. `unreadable` is a missing commit, a symlink, anything else
 * that is not a regular file, a file over 1 MiB, or a file that is not text.
 */
export type CommitFile =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "absent" }
  | { readonly kind: "unreadable" };

/**
 * Git operations the host performs on a workspace. Agents never push and
 * never merge the base: they commit locally and the host does the rest.
 * Every operation runs in the host's own git directory and first checks its
 * seal, throwing `WorkspaceTamperedError` on a mismatch (`push` reports it
 * as a refusal instead).
 * History only grows: merges, never rebases; plain pushes, never forced.
 */
export interface HostGit {
  /**
   * Brings the commits an agent made in its own repository into the host's
   * git directory: the agent's head is read as data, its new objects are
   * re-packed and verified, and the host's branch is moved to it. Every
   * other operation here does this first, so calling it is only needed to
   * learn the agent's head. Returns null when that head cannot be read.
   */
  adopt(workspace: Workspace, signal?: AbortSignal): Promise<Sha | null>;
  /** The commit the host's branch is at, after adopting the agent's commits. */
  head(workspace: Workspace, signal?: AbortSignal): Promise<Sha>;
  /**
   * Commits added to the branch since the workspace was checked out, newest
   * first. Commits that only arrived through a merged-in base are not listed.
   */
  unpushedCommits(workspace: Workspace, signal?: AbortSignal): Promise<Sha[]>;
  /**
   * Every commit reachable from `to` and not from `from`, `from` itself
   * excluded, newest first. Not only the first parent: a push of `to` brings
   * all of them. Both ids must be full commit ids.
   */
  commitsBrought(workspace: Workspace, from: Sha, to: Sha, signal?: AbortSignal): Promise<Sha[]>;
  /** The remote's current head of the workspace branch, or null when the branch is gone. */
  remoteHead(workspace: Workspace, auth: GitAuth, signal?: AbortSignal): Promise<Sha | null>;
  /**
   * The files of `commit` as one commit of the host on `base`, with the
   * host's own message: a message of an agent can close an issue, switch off
   * checks or name an account. No branch is moved.
   */
  asOneCommit(workspace: Workspace, request: OneCommitRequest, signal?: AbortSignal): Promise<Sha>;
  /** Publishes the checked commit to a `hail/` branch. It can only create the branch, never move one. */
  pushNewBranch(workspace: Workspace, request: PushNewBranchRequest): Promise<PushNewBranchOutcome>;
  /**
   * Fetches a branch's tip into the workspace repository without touching
   * the working tree, and returns it. Needed before
   * reading carry facts against the base.
   */
  fetchBranch(
    workspace: Workspace,
    branch: string,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<Sha>;
  /** Fetches the base branch and merges it into the workspace branch. */
  mergeBase(
    workspace: Workspace,
    baseBranch: string,
    auth: GitAuth,
    options?: MergeOptions,
  ): Promise<MergeOutcome>;
  /**
   * The same workspace with `head`, a commit the host just made in it, as the
   * commit it starts from: what comes after is measured from there. A push
   * still names the head it expects on the remote (`expectedRemoteHead`).
   */
  startingAt(workspace: Workspace, head: Sha): Workspace;
  /** Whether two commits hold exactly the same files, whatever lies between them. False when one is not known. */
  sameFiles(workspace: Workspace, one: Sha, other: Sha, signal?: AbortSignal): Promise<boolean>;
  /**
   * Lays the conflicted merge of `theirs`, a commit `mergeBase` returned, out
   * in the working tree. The branch does not move and nothing is committed.
   * Until the merge is concluded or `startOver` puts the workspace back,
   * every other operation that looks at the branch throws.
   *
   * @throws when the two commits merge cleanly.
   */
  openConflict(workspace: Workspace, theirs: Sha, signal?: AbortSignal): Promise<OpenConflict>;
  /**
   * Concludes the open merge from what the working tree holds now, as the
   * host: checks that no marker is left and that nothing but the conflicted
   * files differs from git's own merge, regenerates the lockfiles, and makes
   * the one merge commit. Commits an agent made itself are not used.
   */
  concludeMerge(workspace: Workspace, options?: MergeOptions): Promise<ConcludeOutcome>;
  /** Fetches the remote head of the workspace branch and merges it in, after someone else pushed mid-run. */
  mergeRemoteHead(
    workspace: Workspace,
    auth: GitAuth,
    options?: MergeOptions,
  ): Promise<MergeOutcome>;
  /**
   * Commits whatever the agent left uncommitted or untracked (and not
   * ignored) on the workspace branch, as the host. Resolves true when a
   * commit was made. Does nothing when the agent's repository is on another
   * branch or unreadable: the push refuses that state.
   */
  commitLeftovers(workspace: Workspace, message: string, signal?: AbortSignal): Promise<boolean>;
  /**
   * Puts the workspace back to the commit it was checked out at, before an
   * agent worked in it: the tree, ignored files aside, and the agent's whole
   * repository with its head, index, configuration and hooks. Resolves false
   * when that did not succeed; the workspace must not be used then. It also
   * gives up a merge that `openConflict` laid out.
   */
  startOver(workspace: Workspace, signal?: AbortSignal): Promise<boolean>;
  /**
   * What each new commit adds, from the commit the workspace was checked out
   * at to the local head, as `readHistory` prints it: every commit leaves the
   * host with a push, also one whose content a later commit removes.
   */
  pendingDiff(workspace: Workspace, signal?: AbortSignal): Promise<string>;
  /**
   * The commit a base branch points at, read from the remote now. Its
   * history is fetched, so it can be compared with; no branch or ref is kept.
   */
  baseTip(
    workspace: Workspace,
    baseBranch: string,
    auth: GitAuth,
    signal?: AbortSignal,
  ): Promise<string>;

  /** The full id of a commit named by an untrusted, possibly abbreviated id; null when it names none. */
  resolveCommit(workspace: Workspace, sha: string, signal?: AbortSignal): Promise<Sha | null>;
  /**
   * Whether `sha`, which may be abbreviated and is untrusted, names a commit
   * reachable from `head`. An id that names nothing, or more than one thing, is not.
   */
  contains(workspace: Workspace, head: Sha, sha: string, signal?: AbortSignal): Promise<boolean>;
  /** Whether `file`, a repository path, is a file in commit `sha`. */
  hasFile(workspace: Workspace, sha: string, file: string, signal?: AbortSignal): Promise<boolean>;
  /**
   * The git mode of `file` in commit `sha`, or null when the file is not
   * there, the path is not inside the repository, or `sha` names no commit.
   * A commit that cannot be read throws, so a missing file is never reported
   * for an unreadable commit. A symlink is `120000`: the lookup does not
   * follow it. `100644` and `100755` are regular files.
   */
  fileMode(
    workspace: Workspace,
    sha: string,
    file: string,
    signal?: AbortSignal,
  ): Promise<string | null>;
  /**
   * One file at one commit: its text, or that it was absent, or that it could
   * not be read. A missing commit, a symlink, anything that is not a regular
   * file, a file over 1 MiB and a file that is not text are unreadable. Absent
   * is only a commit that can be read and has no such path. A failure of git
   * itself throws.
   */
  readFile(
    workspace: Workspace,
    sha: string,
    file: string,
    signal?: AbortSignal,
  ): Promise<CommitFile>;
  /**
   * The blob id of a regular file in commit `sha`, or null when the path is
   * unsafe, the file is absent, it is not a regular file, or the commit cannot
   * be read. A symlink is not followed. A missing file and an unreadable
   * commit are both null.
   */
  blobOf(
    workspace: Workspace,
    sha: string,
    file: string,
    signal?: AbortSignal,
  ): Promise<string | null>;
  /**
   * Everything `push` checks before it contacts the remote, and nothing
   * else: `shadowed` when the push would be sent. It never sends, whatever
   * the write mode is or becomes.
   */
  checkPush(workspace: Workspace, check: PushCheck): Promise<PushOutcome>;
  /** Applies the push policy and, when it passes, pushes without force and confirms by reading the remote. */
  push(workspace: Workspace, request: PushRequest): Promise<PushOutcome>;
}

// ---------------------------------------------------------------------------
// Preserved work
// ---------------------------------------------------------------------------

/**
 * Work saved from an interrupted run: one patch holding every committed but
 * unpushed, uncommitted and untracked change. It records the commit it
 * applies to, so it is never applied to anything else.
 */
export interface PreservedWork {
  readonly threadKey: string;
  /** The commit the patch applies to: the head the run started on. */
  readonly baseSha: Sha;
  /** The local head when the work was captured. */
  readonly localHead: Sha;
  /** A binary-safe git patch. */
  readonly patch: Uint8Array;
  /** Why the run was interrupted, as a short fixed word such as `budget` or `shutdown`. */
  readonly reason: string;
  readonly createdAt: Date;
}

/**
 * Where preserved work goes. The store is durable (Postgres), because local
 * disk is scratch only. A patch may contain anything the agent wrote, so the
 * store is host-only and its content is never posted anywhere.
 */
export interface ArtifactWriter {
  savePreservedWork(work: PreservedWork): Promise<{ readonly id: string }>;
}

/** What capturing an interrupted run's work did. */
export type CaptureOutcome =
  | { readonly kind: "nothing-to-save" }
  | { readonly kind: "saved"; readonly id: string; readonly bytes: number }
  | { readonly kind: "too-large"; readonly bytes: number };

/** What applying preserved work did. `base-mismatch` and `does-not-apply` leave the workspace untouched. */
export type ApplyOutcome =
  | { readonly kind: "applied" }
  | { readonly kind: "base-mismatch" }
  | { readonly kind: "does-not-apply" };

/**
 * A push was sent, then failed or was aborted, and the remote could not be
 * read afterwards: whether the commits arrived is unknown. It is not a
 * failed push. The retry reads the remote head first and finds either
 * `nothing-to-push` (it arrived) or pushes again (it did not).
 */
export class PushOutcomeUnknownError extends Error implements ClassifiedError {
  readonly retryClass = "transient" as const;
  /** The commit that may or may not be on the remote. */
  readonly head: Sha;
  constructor(head: Sha, options?: ErrorOptions) {
    super("the outcome of a push is unknown; read the remote head before retrying", options);
    this.name = "PushOutcomeUnknownError";
    this.head = head;
  }
}

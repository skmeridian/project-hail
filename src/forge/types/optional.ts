import type { ConsentGrant } from "./capabilities.js";
import type {
  Actor,
  ChangedFile,
  CheckConclusion,
  CheckStatus,
  IsoTime,
  PrRef,
  PullRequest,
  RepoRef,
  Sha,
  Target,
} from "./domain.js";

/** Server-side branch update. Absent: the host merges the base locally and pushes. */
export interface BranchSync {
  /**
   * Merges the base into the pull request branch (merge, never rebase) only
   * if the head is still `expectedHead`. Throws `head_moved` or `conflict`.
   */
  updateFromBase(pr: PrRef, expectedHead: Sha): Promise<void>;
}

/** Commit-graph questions answered by the forge. Absent: the host answers them with local git. */
export interface RepoGraph {
  behindBy(repo: RepoRef, base: string, head: string): Promise<{ behindBy: number; baseSha: Sha }>;
  isAncestor(repo: RepoRef, ancestor: Sha, descendant: string): Promise<boolean>;
  commit(repo: RepoRef, sha: Sha): Promise<{ parents: readonly Sha[]; committedAt: string }>;
  changedFiles(repo: RepoRef, base: string, head: string): Promise<ChangedFile[]>;
}

/** A CI run (workflow run, pipeline, build). */
export interface PipelineRun {
  readonly id: string;
  /** A name configuration can match on. */
  readonly key: string;
  readonly ref: string;
  readonly headSha: Sha;
  readonly status: CheckStatus;
  readonly conclusion?: CheckConclusion;
  /** Which attempt this is: 1 at first, one more each time it is started again. Absent: the forge does not count. */
  readonly attempt?: number;
  readonly url?: string;
}

/**
 * A failed job in which no step failed: it was broken off from outside.
 *
 * - `unfinished`: the job is over, but a step never ended. The runner went
 *   away without reporting it.
 * - `cancelled`: a step was cancelled in a job that counts as failed. A runner
 *   that shuts down leaves this, and other things may as well.
 */
export interface BrokenOffJob {
  readonly name: string;
  readonly step: "unfinished" | "cancelled";
}

/**
 * Reading a CI system. Separate from `Checks` on purpose: reading results is
 * portable, reading failure output is not. Hail runs the repository's
 * configured checks on the host; this is only for reading failure output.
 *
 * Read-only: nothing here changes the forge. Starting CI again is the
 * separate {@link CiReruns} capability, so a credential or a code path that
 * may only read cannot re-run anything.
 */
export interface CiPipelines {
  list(
    repo: RepoRef,
    filter: { headSha?: Sha; ref?: string; key?: string },
  ): Promise<PipelineRun[]>;
  /**
   * Log text of the failed part of a run (`runId` is `PipelineRun.id`, the
   * same id as `CheckRun.pipelineId`), already bounded in size by the
   * adapter: the end of the log, from a line start. Untrusted text that can
   * hold credentials: redact it before it is stored or enters a prompt.
   * Empty when there is no log. An adapter may ignore `signal`, so a caller
   * that needs a time limit must not wait for the answer beyond it.
   */
  failedLog(repo: RepoRef, runId: string, maxBytes: number, signal?: AbortSignal): Promise<string>;
  /**
   * The jobs of a run that were broken off, from the CI system's own record
   * of their steps and never from what a step printed. A name that several
   * jobs share is left out. Absent: the CI system has no such record.
   */
  brokenOff?(repo: RepoRef, runId: string, signal?: AbortSignal): Promise<BrokenOffJob[]>;
}

/**
 * The WRITE half of CI: starting a run again. A side effect on the forge that
 * spends the repository's CI minutes, so it is a capability of its own
 * (`CodeHost.ciReruns`), needs a credential with that permission, and goes
 * through consent and the effect table like every other write. Absent: the
 * forge cannot re-run, or the installation did not grant it; the check
 * reaction then hands the failure to a human or the fixer instead.
 */
export interface CiReruns {
  rerun(repo: RepoRef, runId: string, options?: { failedOnly?: boolean }): Promise<void>;
}

/** A pull request's place in a merge queue. */
export interface MergeQueueEntry {
  readonly pr: PrRef;
  /**
   * The head commit of the pull request that is queued. Never the commit a
   * queue builds to test the change on top of its base: that one always
   * differs, and a caller takes a different head for a changed pull request.
   */
  readonly headSha: Sha;
  readonly state: "queued" | "awaiting_checks" | "mergeable" | "unmergeable" | "locked" | "unknown";
  readonly enqueuedAt?: string;
  /** The forge's id of this entry. A pull request queued again gets another one. */
  readonly id?: string;
  /** The account that queued it. Absent when the forge does not say or the account is gone. */
  readonly enqueuedBy?: Actor;
}

/** Another pull request in the same merge queue, with its present head. */
export interface QueuedOther {
  readonly pr: PrRef;
  readonly headSha: Sha;
  /** The commit the queue built for it, or null while there is none or the forge does not say. */
  readonly commit: Sha | null;
}

/**
 * What the commit that a merge queue built for a pull request stands for: the
 * pull request and every one ahead of it. One answer of the forge, so its
 * parts belong together.
 */
export interface QueueLine {
  /** The forge's id of the pull request's entry. */
  readonly id: string;
  /** The present head of the pull request. */
  readonly headSha: Sha;
  /** The commit the queue built and tests, or null while there is none. */
  readonly commit: Sha | null;
  readonly ahead: readonly QueuedOther[];
  /** The pull requests behind it, as far as the list says: what the queue built for them holds this one too. */
  readonly behind: readonly QueuedOther[];
  /** False when the list came back cut off or with a gap: more may be ahead than `ahead` says. */
  readonly complete: boolean;
}

/**
 * Why a merge queue let go of a pull request. `unknown`: the forge gave no
 * reason, or one its adapter does not know. Never read it as one of the others.
 */
export type QueueRemovalReason =
  "merged" | "checks-failed" | "checks-timed-out" | "conflict" | "manual" | "unknown";

/** The last time a merge queue let go of a pull request. */
export interface QueueRemoval {
  readonly at: string;
  readonly reason: QueueRemovalReason;
  /**
   * The commit the queue had built for the entry and ran the checks on. Not
   * the pull request's head. It can hold other pull requests of the queue as
   * well. Absent: the forge names none, for example when it could not build one.
   */
  readonly batchSha?: Sha;
}

/** A forge-side merge queue (or merge train). */
export interface MergeQueue {
  enabledFor(repo: RepoRef, baseBranch: string): Promise<boolean>;
  /** The entry, or null when the pull request is not queued. */
  entry(pr: PrRef): Promise<MergeQueueEntry | null>;
  /** Enqueues only if the head is still `expectedHead`; throws `head_moved` otherwise. */
  enqueue(pr: PrRef, expectedHead: Sha): Promise<void>;
  dequeue(pr: PrRef): Promise<void>;
  /**
   * The last removal the forge has on record, or null when there is none. It
   * can be older than an entry the caller knows of: compare `at`. Absent: the
   * forge keeps no such record, or the adapter does not read it.
   */
  lastRemoval?(pr: PrRef): Promise<QueueRemoval | null>;
  /**
   * What the queue's commit for this pull request stands for, or null when it
   * is not queued. Absent: the forge does not say, so nothing may be claimed
   * about that commit.
   */
  line?(pr: PrRef): Promise<QueueLine | null>;
  /**
   * The commit that the queue built `batch` on: the base branch, or what it
   * built for the entries ahead. Null for a commit without a parent; throws
   * `not_found` for one that is not there. Absent: whose failure a check on
   * `batch` is stays open, and a person is asked.
   */
  builtOn?(repo: RepoRef, batch: Sha): Promise<Sha | null>;
}

/** One version of a body: its text after an edit, and who made the edit. */
export interface BodyRevision {
  readonly body: string;
  /** Null: an account that is gone, hidden or without an id. */
  readonly editor: Actor | null;
  /** When the edit was made. Absent: not known. */
  readonly editedAt?: IsoTime;
}

/** Who wrote the body of a pull request. */
export interface BodyHistory {
  /** Who last edited it: null when nobody did, undefined when that is not certain. */
  readonly editor: Actor | null | undefined;
  /**
   * Every version there was, newest first and the author's own text last, by
   * the author's account id. The first is the body itself. Undefined when the
   * forge does not give them all.
   */
  readonly revisions?: readonly BodyRevision[];
}

/**
 * Who last edited a body or title. Body trust depends on it: a body counts as
 * instruction only if its last editor is trusted. Absent: trust falls back to
 * the stricter rule configured for the forge.
 */
export interface EditHistory {
  lastEditors(target: Target): Promise<{ body: Actor | null; title: Actor | null }>;
  /**
   * Who wrote the body of `pull`. The answer belongs to exactly the text in
   * `pull.body`. It may cost a request, so ask once per job. An adapter may
   * answer "not certain" at no cost for a body without a line that could
   * instruct; `anyText` asks about every body. Throws when asking again later
   * can help.
   */
  bodyHistory?(pull: PullRequest, options?: { readonly anyText?: boolean }): Promise<BodyHistory>;
  /** When the label was last added, or null when unknown. */
  labelAddedAt(target: Target, label: string): Promise<string | null>;
  /**
   * Who last added the label that is on the target now, and when. Returns
   * null when the label is absent or the forge kept no record of who added
   * it; throws `HostError` when the record could not be read whole. Optional:
   * absent where the forge has no such record at all. `label` consent needs
   * it (see {@link ConsentGrant}); without it that mode grants nothing.
   */
  labelAppliedBy?(target: Target, label: string): Promise<ConsentGrant | null>;
  /**
   * Who last requested the account `accountId` as a reviewer, and when.
   * Null when that request was never recorded or the account that made it
   * is gone. Throws `HostError` when the record could not be read whole.
   * Absent where the forge has no such record. Reviewer consent for a listed
   * bot needs it; without it that opt-in grants nothing.
   */
  reviewRequestedBy?(target: Target, accountId: string): Promise<ConsentGrant | null>;
}

/**
 * The forge's own permission level for an account on a repository,
 * normalised. Adapters map their native levels onto these; an account with
 * no access is `none`.
 */
export type ForgePermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";

/**
 * Live reads of what the forge itself says about an account. Absent: the
 * forge-permission and team sources of roles are unreadable and grant nothing.
 *
 * Implementations answer for the account with the given `id`. Where the
 * forge's API is addressed by login, the adapter must confirm that the login
 * still belongs to that id and throw when it does not; it never answers from
 * a display name, an e-mail address or an "author association" string. "No
 * access" is an answer; a read that failed throws, and is never `none`.
 */
export interface PermissionLookup {
  /** The account's permission on the repository, read live. Throws when it cannot be read. */
  permissionOf(
    repo: RepoRef,
    account: { readonly id: string; readonly login: string },
  ): Promise<ForgePermission>;
  /** Whether the account is a member of the team or group, read live. Throws when it cannot be read. */
  isTeamMember?(
    repo: RepoRef,
    team: string,
    account: { readonly id: string; readonly login: string },
  ): Promise<boolean>;
}

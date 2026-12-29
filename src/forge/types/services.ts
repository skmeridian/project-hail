import type {
  Actor,
  ApprovalSummary,
  ChangedFile,
  CheckAnnotation,
  CheckRun,
  Comment,
  ForgeIdentity,
} from "./domain.js";
import type {
  Issue,
  IssueRef,
  MergeMethod,
  Mergeability,
  PrRef,
  PrSize,
  PrState,
} from "./domain.js";
import type {
  BranchHistory,
  PullCommit,
  PullRequest,
  RateBudget,
  RepoRef,
  Review,
  ReviewText,
  ReviewDismissal,
  ReviewThread,
  Sha,
  Target,
} from "./domain.js";

/** Filter for {@link PullRequests.list}. */
export interface PrFilter {
  readonly state?: PrState | "all";
  readonly headBranch?: string;
  readonly baseBranch?: string;
  readonly label?: string;
  /**
   * Only pull requests updated at or after this time. A way to read less, not
   * a guarantee of completeness: most forges answer it page by page from a
   * list sorted by update time, and rows move while it is read. Polling
   * therefore does not use it and lists every open pull request.
   */
  readonly updatedSince?: string;
}

/** Options for {@link PullRequests.merge}. */
export interface MergeOptions {
  readonly method: MergeMethod;
  /** Mandatory. The merge happens only if the head is still this commit. */
  readonly expectedHead: Sha;
  /**
   * Asks the forge to delete the head branch with the merge, where its merge
   * call can do that. GitHub's cannot; see {@link RepoMeta.deleteBranch}.
   */
  readonly deleteBranch?: boolean;
  /**
   * Title and body of the commit a squash or merge writes, built by the host
   * from trusted fields only. An adapter that does not support them leaves
   * the forge's own default message in place.
   */
  readonly commitTitle?: string;
  readonly commitBody?: string;
}

/** Pull request reads and writes. Every read throws `HostError` rather than guess. */
export interface PullRequests {
  get(pr: PrRef): Promise<PullRequest>;
  /**
   * Whether `branch` now contains the commit that the merge of this pull request made. False also
   * while the forge does not name that commit yet. A later revert keeps it true.
   */
  mergedInto?(pr: PrRef, branch: string): Promise<boolean>;
  /** Returns every match or throws `HostError("truncated")`; adapters paginate internally. */
  list(repo: RepoRef, filter?: PrFilter): Promise<PullRequest[]>;
  mergeability(pr: PrRef): Promise<Mergeability>;
  /**
   * Who made the head branch point at the current head. Null: the forge names
   * nobody. Optional: absent where the forge does not record pushes. Never
   * taken from the commit itself, whose author is free text.
   */
  lastPusher?(pull: PullRequest): Promise<Actor | null>;
  /**
   * The commits of the pull request, up to exactly this head, whose signature
   * the forge does not call verified. An incomplete list throws. Optional:
   * absent where the forge does not say.
   */
  unsignedCommits?(pull: PullRequest): Promise<readonly Sha[]>;
  /**
   * Every commit of the pull request, oldest first, up to exactly this head.
   * An incomplete list throws. Optional: absent where the adapter does not
   * read them. Messages are untrusted text.
   */
  commits?(pull: PullRequest): Promise<readonly PullCommit[]>;
  /**
   * Who changed the head branch, newest first. Optional: absent where the
   * host does not record it. Absence is not an empty list. A read only.
   */
  branchChanges?(pull: PullRequest): Promise<BranchHistory>;
  /**
   * Whether the base branch has, now, commits that exactly this head lacks.
   * For a forge whose {@link mergeability} does not always say. Optional:
   * absent where it does, or where the adapter cannot tell.
   */
  behindBase?(pull: PullRequest): Promise<boolean>;
  /** Issues the pull request body will close, or `truncated`; absent when the forge cannot read this. */
  closes?(pr: PrRef): Promise<readonly { readonly repo: string; readonly number: number }[]>;
  size(pr: PrRef): Promise<PrSize>;
  /** Every changed file, or `truncated`. */
  files(pr: PrRef): Promise<ChangedFile[]>;
  /** The unified diff of the pull request. */
  diff(pr: PrRef): Promise<string>;
  /**
   * The number of the merged pull request that brought a commit into
   * `baseBranch`, as the forge records it, or null when it names none or more
   * than one. Never read from the commit message, which anybody can write.
   * Absent where the forge has no such record.
   */
  mergedWith?(repo: RepoRef, commit: Sha, baseBranch: string): Promise<number | null>;
  create(
    repo: RepoRef,
    input: { head: string; base: string; title: string; body: string; draft?: boolean },
  ): Promise<PullRequest>;
  update(pr: PrRef, patch: { title?: string; body?: string; baseBranch?: string }): Promise<void>;
  /** Forges with title-prefix drafts rewrite the title. Throws `unsupported` where drafts do not exist. */
  setDraft(pr: PrRef, draft: boolean): Promise<void>;
  /**
   * Merges only if the head is still `expectedHead`; otherwise throws
   * `HostError("head_moved")`. Where the forge has no native guard the adapter
   * re-reads the head immediately before and verifies the merged commit after.
   */
  merge(pr: PrRef, options: MergeOptions): Promise<{ mergeCommit?: Sha }>;
}

/** Conversation comments. */
export interface Comments {
  /** Posts a comment. The caller has already passed `body` through the outbound guard. */
  post(target: Target, body: string, options?: { as?: ForgeIdentity }): Promise<Comment>;
  /** Every comment (optionally since a time), oldest first, or `truncated`. */
  list(target: Target, options?: { since?: string }): Promise<Comment[]>;
  /** One comment, or null when it is gone. */
  get(repo: RepoRef, commentId: string, target?: Target): Promise<Comment | null>;
}

/** Labels. Absent from a `CodeHost` whose forge has no pull request labels. */
export interface Labels {
  list(target: Target): Promise<string[]>;
  /** Idempotent: adding a present label is not an error. */
  add(target: Target, labels: readonly string[]): Promise<void>;
  /** Idempotent: removing an absent label is not an error. */
  remove(target: Target, labels: readonly string[]): Promise<void>;
  ensure(
    repo: RepoRef,
    label: { name: string; color: string; description?: string },
  ): Promise<"exists" | "created">;
  /**
   * A label the repository offers, as it spells the name, or null when it has
   * none. A host may find it whatever the letter case. Optional: absent on an
   * adapter that cannot ask.
   */
  find?(repo: RepoRef, name: string): Promise<string | null>;
}

/** Reviews and approvals. */
export interface Reviews {
  list(pr: PrRef): Promise<Review[]>;
  /**
   * The text of every review with who changed it, or `truncated`. Optional:
   * where it is absent nobody can tell whether a review's text is still its
   * author's.
   */
  texts?(pr: PrRef): Promise<ReviewText[]>;
  /**
   * Every dismissal of a review, oldest first, or `truncated`. Optional: where
   * it is absent nobody can tell who dismissed a review or what it had said.
   */
  dismissals?(pr: PrRef): Promise<ReviewDismissal[]>;
  /**
   * Approves as the bot, at one commit. `expectedHead` is mandatory, like the
   * merge guard: an approval is a verdict, a verdict binds to a commit, and an
   * approval sent without the commit it was decided on can land on a head
   * nobody reviewed. Throws `HostError("head_moved")` when the head differs;
   * where the forge takes no commit on approval the adapter re-reads the head
   * immediately before approving.
   */
  approve(pr: PrRef, body: string, options: { expectedHead: Sha }): Promise<void>;
  /** The forge's verdict and each approver's record, with the commit each applied to when known. */
  approvals(pr: PrRef): Promise<ApprovalSummary>;
  /** Asks accounts to review. Optional: absent where the forge has no reviewer requests. */
  requestReview?(
    pr: PrRef,
    logins: readonly string[],
    options?: { as?: ForgeIdentity },
  ): Promise<void>;
}

/** Review threads. */
export interface ReviewThreads {
  /** Every thread, or `truncated`. A partial list would let an unresolved thread go unseen. */
  list(pr: PrRef): Promise<ReviewThread[]>;
  /** Replies in a thread. Resolves only once the reply is visible to others. */
  reply(pr: PrRef, threadId: string, body: string): Promise<void>;
  /**
   * Marks a thread resolved or unresolved. Optional: absent where
   * `capabilities.threadResolve` is false; the host then records resolution itself.
   */
  setResolved?(pr: PrRef, threadId: string, resolved: boolean): Promise<void>;
}

/** A check the code host itself requires before a merge into a branch. */
export interface RequiredCheck {
  /** The name the host waits for, taken literally unless `pattern` is set. */
  readonly name: string;
  /** `name` is a pattern (`*` any run of characters, `?` one): at least one check must match, and all that do must pass. */
  readonly pattern?: true;
  /**
   * The producer the host accepts, when it names one. It covers a more
   * specific `CheckRun.sourceId` that starts with this id and a colon: a host
   * may require "this app" where a result names the app and its workflow.
   * Absent: the host accepts the check from any producer.
   */
  readonly sourceId?: string;
}

/** A kind of rules that could not be read. Host-written words, safe to show. */
export interface UnreadRules {
  /** What it is, such as `rulesets`. */
  readonly rules: string;
  /** The read permission the account needs for it, in the forge's own terms. */
  readonly permission: string;
}

/** What the rules of one source ask of a merge, where Hail can check it by itself. The strictest value wins. */
export interface MergeTerms {
  /** Approving reviews needed. */
  readonly approvals: number;
  /** One approval more is needed when the author is not known to be a person. */
  readonly extraForBotAuthor: boolean;
  /** Changed files with a code owner need that owner's approval. */
  readonly codeOwners: boolean;
  /** The merge methods allowed; null: any. */
  readonly methods: readonly MergeMethod[] | null;
  /** The merge must go through the merge queue. */
  readonly queue: boolean;
  /** That queue merges a group once its last commit passed, whatever became of the commits before it. */
  readonly queueOnLast?: true;
  /** Every commit of the pull request must be signed and verified. */
  readonly signed: boolean;
}

/**
 * Rules of one source (rulesets, a branch protection) that Hail leaves to the
 * host. Unless `mayBypass` is false a caller must not merge, because the host
 * may let this account merge around them.
 */
export interface RulesLeftToHost {
  /** The host's name of each rule or type of rule that Hail cannot check. */
  readonly rules: readonly string[];
  /** The rules Hail can check. Absent: none. */
  readonly terms?: MergeTerms;
  /** As in `RequiredChecks.unread`: false only when the host said so. */
  readonly mayBypass: boolean | null;
  /**
   * Whether the host can say that the account is bound by them. False: it
   * never does here, so taking the account off a bypass list changes nothing.
   */
  readonly confirmable: boolean;
}

/** A rule that was read and that Hail cannot evaluate, so nothing is known about whether it is met. */
export interface UnevaluatedRule {
  /** `workflow`: a workflow that must have run. `unknown`: a type of rule this build does not know. */
  readonly kind: "workflow" | "unknown";
  /** What the host calls it: a workflow file, or the type. Untrusted text; quote it. */
  readonly name: string;
}

/** What a code host answered when asked which checks a branch requires. */
export interface RequiredChecks {
  /** Everything that could be read. */
  readonly checks: readonly RequiredCheck[];
  /**
   * Null when the list is complete. Otherwise the kinds of rules that could
   * not be read, and whether the account Hail merges as may bypass them.
   * False only when the host said that it may not; null when the host does
   * not say, which a caller must treat like true.
   *
   * Invariant: a missing permission or an unusable answer is stated here; it
   * is never an empty list.
   */
  readonly unread: {
    readonly parts: readonly UnreadRules[];
    readonly mayBypass: boolean | null;
  } | null;
  /**
   * Rules that Hail read and cannot evaluate. Absent or empty: none. A caller
   * must not merge while there is one: the host does not hold an account that
   * may bypass its rules to them either.
   */
  readonly unevaluated?: readonly UnevaluatedRule[];
  /** Rules about a merge that Hail does not check itself and leaves to the host. Absent or empty: none. */
  readonly leftToHost?: readonly RulesLeftToHost[];
  /**
   * Whether the rules ask that every conversation on the changes is resolved.
   * Absent: not known, which a caller must treat like true.
   */
  readonly conversations?: boolean;
  /**
   * True when the host says that the account may not push to the branch and
   * nothing shows that its credential may write contents at all. That "no"
   * then says nothing about the rules of the branch, so nobody knows whether
   * one keeps the account out. A caller must not merge. Absent: not so.
   */
  readonly pushUnknown?: true;
}

/** Check results. */
export interface Checks {
  /**
   * The current result per check name at a commit; superseded attempts are the adapter's problem.
   *
   * `baseBranch` names the branch whose workflow files say which results count
   * (`CheckRun.otherWorkflow`), read as it is now. Without it that is the
   * default branch. A caller gives only a branch the operator listed
   * ({@link comparedBase}): anybody who may push can change another one.
   * An adapter that compares no workflow files ignores it.
   */
  atCommit(
    repo: RepoRef,
    sha: Sha,
    options?: { readonly baseBranch?: string },
  ): Promise<CheckRun[]>;
  /**
   * The checks the host requires before a merge into `branch`, reported or
   * not. Optional: absent where `capabilities.requiredChecks` is false.
   * Throws `rate_limited` and `transient`; anything lasting is in `unread`.
   */
  requiredFor?(repo: RepoRef, branch: string): Promise<RequiredChecks>;
  /**
   * The first remarks of one result (`id` is `CheckRun.annotationsId`), as
   * many as the adapter reads at once. Optional: absent where the host has
   * none. An empty list says nothing about why the check failed.
   */
  annotations?(repo: RepoRef, id: string, signal?: AbortSignal): Promise<CheckAnnotation[]>;
  /**
   * The `CheckRun.sourceId` of the checks this account publishes. Optional,
   * together with `publishOwn`: absent where the adapter cannot publish a
   * check that a rule can bind to this account.
   */
  ownSource?(): Promise<string>;
  /**
   * Publishes a check of this account at a commit; it replaces an earlier
   * one of the same name there. Throws `forbidden` when the account may not.
   */
  publishOwn?(repo: RepoRef, check: OwnCheck): Promise<void>;
}

/** What Hail's own check can say. */
export type OwnCheckState = "pending" | "success" | "failure";

/** A check Hail publishes. Its text is host-written: no pull request text, no model output. */
export interface OwnCheck {
  readonly name: string;
  readonly sha: Sha;
  readonly state: OwnCheckState;
  /** One plain sentence. */
  readonly summary: string;
}

/** Issues. Needed only by the planned issue-to-pull-request builder. */
export interface Issues {
  get(issue: IssueRef): Promise<Issue | null>;
  list(
    repo: RepoRef,
    filter?: { state?: "open" | "closed" | "all"; labels?: readonly string[] },
  ): Promise<Issue[]>;
  create(
    repo: RepoRef,
    input: { title: string; body: string; labels?: readonly string[] },
  ): Promise<Issue>;
  update(
    issue: IssueRef,
    patch: { title?: string; body?: string; state?: "open" | "closed" },
  ): Promise<void>;
}

/** Something a web URL can be built for. */
export type WebTarget =
  | Target
  | { readonly kind: "commit"; readonly repo: RepoRef; readonly sha: Sha }
  | { readonly kind: "repo"; readonly repo: RepoRef };

/**
 * What stands at a path of a commit. `too-large`: above the caller's limit,
 * so it was not read. `not-text`: a directory, a submodule or a file that is
 * not UTF-8.
 */
export type RepoFile =
  | { readonly kind: "text"; readonly text: string; readonly bytes: number }
  | { readonly kind: "too-large"; readonly bytes: number }
  | { readonly kind: "not-text" };

/** Repository facts and URL building. */
export interface RepoMeta {
  /**
   * The forge's immutable id of the repository (`RepoRef.id`), read now.
   * Absent on an adapter that cannot read one; its repositories then cannot
   * be owned, and an instance that serves them refuses to start.
   */
  stableId?(repo: RepoRef): Promise<string>;
  /**
   * Whether anybody can read the repository, read now. False only when the
   * forge says that it is not public. Absent on an adapter that cannot tell;
   * a caller then takes the repository for public.
   */
  isPublic?(repo: RepoRef): Promise<boolean>;
  defaultBranch(repo: RepoRef): Promise<string>;
  /** Head commit of a branch, or null when the branch does not exist. */
  branchHead(repo: RepoRef, branch: string): Promise<Sha | null>;
  /**
   * The file at `path` as it is at `commit`, a full commit id. Null only when
   * that commit exists and has nothing there; a read that failed throws.
   * A code host may follow a symbolic link inside the repository, so the
   * content is no proof that a file of its own stands at that path.
   * Absent on an adapter that cannot read one.
   */
  fileAt?(repo: RepoRef, path: string, commit: Sha, maxBytes: number): Promise<RepoFile | null>;
  /**
   * Deletes a branch that points at `expectedHead`; at any other commit it
   * throws `head_moved` and the branch stays. A branch that is gone is done.
   * The caller has already checked that no open pull request targets it.
   */
  deleteBranch(repo: RepoRef, branch: string, expectedHead: Sha): Promise<void>;
  /** HTTPS clone URL with no credentials in it. */
  cloneUrl(repo: RepoRef): string;
  /** The fetchable ref for a pull request head, or null when the branch itself must be fetched. */
  prHeadRefspec(pr: PrRef): string | null;
  webUrl(target: WebTarget): string;
}

/** Credentials for `git` over HTTPS, handed to the child through its environment, never placed in a URL. */
export interface GitCredentials {
  readonly username: string;
  readonly password: string;
  readonly expiresAt?: Date;
  /**
   * `read`: the forge issued this credential WITHOUT write access to the
   * repository; it cannot push. An adapter sets it only when that is a fact
   * of how the token was minted, never as a promise about how it will be
   * used. Absent: the credential may be able to push, and the write guard
   * withholds it outside `live`.
   */
  readonly access?: "read";
}

/**
 * Credentials the host may hand to `git push`. The `use` field only names the
 * type; it proves nothing, since any object can carry it. What the push
 * checks is that the write guard itself issued this very object for this
 * repository (`isIssuedPushCredential`): a copy, a hand-made object and a
 * fetch credential with the field added are all refused.
 */
export interface PushCredentials extends GitCredentials {
  readonly use: "push";
}

/** Who the bot is on this forge, and credentials derived from that identity. */
export interface Identity {
  /**
   * The account Hail works as. `repo` selects the credential, as everywhere:
   * give it when one is at hand, because some credentials (a GitHub App's) are
   * always for one repository and cannot answer without it.
   */
  whoami(as?: ForgeIdentity, repo?: RepoRef): Promise<Actor>;
  /**
   * The account with this stable id, or null when the forge shows none.
   * `repo` selects the credential. Optional: absent on an adapter that cannot
   * ask. For telling a person about a mistyped id, never for a decision.
   */
  account?(id: string, repo: RepoRef): Promise<Actor | null>;
  /** True for the bot's own account in any spelling the forge uses. */
  isSelf(login: string): boolean;
  /** True for accounts the forge knows to be automation. */
  isBotAccount(actor: Actor): boolean;
  /**
   * Credentials for reading with `git` (clone, fetch, ls-remote), or null
   * when there are none to give: the remote is then used anonymously.
   * Short-lived where the forge supports it. Used only by the host; agents
   * never receive these. Never hand the result to a push: ask
   * {@link Identity.pushCredentials}.
   *
   * Through the write guard, outside `live`, this answers null unless the
   * credential is marked `access: "read"`: a shadowed or switched-off
   * repository gets no token that could push, whoever ends up holding it.
   */
  gitCredentials(repo: RepoRef, as?: ForgeIdentity): Promise<GitCredentials | null>;
  /**
   * Credentials for `git push`. Obtaining them is a WRITE: the write guard
   * hands out the real ones only while the repository is live, a stand-in in
   * shadow and nothing when writes are off. An adapter whose forge issues one
   * kind of token returns the same secret here as from `gitCredentials`; the
   * guard then withholds both outside `live`.
   */
  pushCredentials(repo: RepoRef, as?: ForgeIdentity): Promise<PushCredentials>;
  /** Empty array when the forge reports no budget. */
  rateBudget(repo?: RepoRef): Promise<RateBudget[]>;
}

import {
  formatThreadKey,
  isValidForgeId,
  isValidRepoSlug,
  parseThreadKey,
} from "../../util/threadKey.js";

/** The code-host products Hail has (or plans) an adapter for. */
export type ForgeKind = "github" | "gitlab" | "azure-devops" | "bitbucket" | "gitea";

/**
 * A repository on one configured forge instance.
 * `slug` is the forge's own path (`owner/name`, a nested `group/sub/project`,
 * `org/project/repo`, `workspace/repo`). Adapters parse it; the core never
 * does. It contains no whitespace, `#`, `:` or `@`, because thread and dedupe
 * keys are built from it.
 */
export interface RepoRef {
  /** The key of the forge instance in configuration (`forges.<forgeId>`). */
  readonly forgeId: string;
  /**
   * In the forge's canonical spelling: adapters fold case with
   * `foldRepoSlug` under their forge's {@link slugCaseOf} rule before a slug
   * enters a key, so `Octo-Org/Widgets` and `octo-org/widgets` are one thread.
   */
  readonly slug: string;
  /**
   * The forge's immutable repository id, where it has one. A slug changes on
   * rename or transfer; this does not. Adapters set it whenever the forge
   * reports it (in API reads and in webhook events), and the thread store
   * uses it so a rename re-keys a thread instead of forking it. Opaque.
   */
  readonly id?: string;
}

/**
 * How each forge compares repository paths. On an `insensitive` forge two
 * spellings that differ only in case name the same repository, so slugs are
 * folded to lower case before they become part of a thread key. Every forge
 * Hail knows today is case-insensitive (the experimental adapters state this
 * from vendor documentation, not from a live instance); a forge kind added later must be
 * listed here before it compiles.
 */
export const SLUG_CASE: Readonly<Record<ForgeKind, "insensitive" | "sensitive">> = {
  github: "insensitive",
  gitlab: "insensitive",
  "azure-devops": "insensitive",
  bitbucket: "insensitive",
  gitea: "insensitive",
};

/** The case rule for repository slugs on a forge of this kind. */
export function slugCaseOf(kind: ForgeKind): "insensitive" | "sensitive" {
  return SLUG_CASE[kind];
}

/** A pull request (merge request). `number` is the user-visible number. */
export interface PrRef {
  readonly repo: RepoRef;
  readonly number: number;
}

/** An issue. */
export interface IssueRef {
  readonly repo: RepoRef;
  readonly number: number;
}

/** Something comments and labels attach to. Some forges share one number space, most do not. */
export type Target = ({ readonly kind: "pr" } & PrRef) | ({ readonly kind: "issue" } & IssueRef);

/** A full commit id in lower-case hex. A review, an approval and a merge always name one. */
export type Sha = string;

/** An ISO-8601 timestamp as the forge reported it. */
export type IsoTime = string;

/**
 * Which credential a call uses. `bot` is the installation's own identity;
 * `operator` is a human account, used only where a forge or an external
 * reviewer ignores bot accounts.
 */
export type ForgeIdentity = "bot" | "operator";

/** An account on the forge. */
export interface Actor {
  readonly login: string;
  /**
   * The forge's stable account id. Unlike the login it survives a rename and
   * is never reused, so a decision that must outlive a rename (who applied
   * the consent label, "is this the bot's own account") compares this.
   * Undefined: the adapter did not read one.
   */
  readonly id?: string;
  /** True when the forge marks the account as a bot, app or service account. Undefined: the forge does not say. */
  readonly isBot?: boolean;
}

const hasId = ({ id }: Actor): boolean => id !== undefined && id !== "";

/**
 * True when two actors are known to be the same account: both carry a stable
 * id, and it is the same one. For everything that GRANTS something, such as
 * taking an edited comment for its author's own words. A login proves
 * nothing: it can be renamed, and registered again by somebody else.
 */
export function surelySameAccount(a: Actor, b: Actor): boolean {
  return hasId(a) && a.id === b.id;
}

/**
 * True unless two actors are known to be different accounts: by stable id
 * when both carry one, otherwise by login in any case. For everything that
 * STOPS something, such as the rule that nobody approves an own pull request.
 */
export function maybeSameAccount(a: Actor, b: Actor): boolean {
  if (hasId(a) && hasId(b)) return a.id === b.id;
  return a.login.toLowerCase() === b.login.toLowerCase();
}

/** Pull request lifecycle state. */
export type PrState = "open" | "closed" | "merged";

/** A pull request as read from the forge. Every text field is untrusted data. */
export interface PullRequest {
  readonly ref: PrRef;
  /** Opaque forge id for calls that need one. Never parsed outside the adapter. */
  readonly hostId: string;
  readonly state: PrState;
  /** Native draft flag, or the forge's title-prefix convention where that is how drafts work. */
  readonly draft: boolean;
  readonly title: string;
  readonly body: string;
  readonly author: Actor;
  readonly headBranch: string;
  readonly headSha: Sha;
  /** True when the head lives in another repository. Hail never pushes to a fork. */
  readonly headIsFork: boolean;
  readonly baseBranch: string;
  readonly labels: readonly string[];
  /** Accounts asked to review, or assigned where the forge has no reviewer concept. Basis of `reviewer` consent. */
  readonly requestedReviewers: readonly Actor[];
  readonly updatedAt: IsoTime;
  readonly mergedAt?: IsoTime;
  /** Absent also on a merged one where the code host does not say it, as GitHub does not. Nothing may depend on it. */
  readonly mergeCommit?: Sha;
  readonly url: string;
  /** The forge will merge by itself once its conditions hold. Undefined: not reported. Hail's gate still decides. */
  readonly autoMerge?: boolean;
  /** The pull request sits in a merge queue. Dequeue before pushing to it. Undefined: not reported or no queue. */
  readonly inMergeQueue?: boolean;
  /** For a fork head: maintainers may push to it. Hail still never pushes to a fork. Undefined: not reported. */
  readonly maintainerCanModify?: boolean;
  /**
   * Who last edited the body; null when the forge says nobody did (the author's
   * text stands). Undefined: the forge does not report it, and the body is then
   * NOT trusted. `Spec:` lines and body markers count as instruction only when
   * the last editor is trusted.
   */
  readonly bodyLastEditor?: Actor | null;
}

/** Whether the pull request can merge, normalised across forges. */
export interface Mergeability {
  /** Content conflict against the base. `unknown` while the forge is still computing. */
  readonly conflicts: "none" | "conflicting" | "unknown";
  /** The head lacks base commits. Undefined: the forge does not report it. */
  readonly behindBase?: boolean;
  /** The base branch uses a merge queue. Undefined: not asked, or not known. No adapter sets it. */
  readonly baseHasQueue?: boolean;
  /** The forge's own protection verdict. Advisory: Hail's gate decides. */
  readonly hostVerdict?: "clean" | "blocked" | "unstable" | "unknown";
  /** Raw forge value, for logs and notices only. */
  readonly raw?: string;
  /** The pull request is a draft, which blocks a merge on most forges. Undefined: not reported. */
  readonly draft?: boolean;
  /** The pull request is in the merge queue right now. Undefined: not reported or no queue. */
  readonly inMergeQueue?: boolean;
  /**
   * The forge's stated reasons for `hostVerdict: "blocked"`, as stable
   * lowercase codes (`required-checks`, `review-required`, `conflicts`,
   * `draft`, `behind-base`, `queue`). For notices; an empty or absent list
   * never means "not blocked".
   */
  readonly blockedReasons?: readonly string[];
}

/** The forge's overall approval verdict for a pull request. */
export type ApprovalState = "approved" | "changes_requested" | "review_required" | "none";

/** One approver's current position (a review, an approval, a vote). */
export interface ApprovalRecord {
  readonly approver: Actor;
  readonly state: "approved" | "changes_requested";
  /** The commit the approval applied to, when the forge records it. Without it the approval binds to nothing. */
  readonly commit?: Sha;
  /** Whether this account may give an approval that counts. Undefined: the forge does not say, and it does not count where Hail checks the rule itself. */
  readonly canApprove?: boolean;
  readonly at: IsoTime;
}

/** Normalised approvals: the forge's verdict plus each approver's record. */
export interface ApprovalSummary {
  readonly state: ApprovalState;
  readonly approvers: readonly ApprovalRecord[];
}

/** Size of a pull request. A null count means the forge does not report it. */
export interface PrSize {
  readonly changedFiles: number;
  readonly additions: number | null;
  readonly deletions: number | null;
}

/** One commit of a pull request, as the forge lists it. `message` and `emails` are untrusted text. */
export interface PullCommit {
  readonly sha: Sha;
  readonly message: string;
  /** The parent commits, first parent first; two or more is a merge. */
  readonly parents: readonly Sha[];
  /**
   * The accounts the forge matches to the commit's author and committer.
   * Weak: whoever makes a commit chooses the names in it. Good enough to
   * become suspicious, never to trust.
   */
  readonly accountIds: readonly string[];
  /** The addresses the commit states for its author and its committer. Personal data: for a comparison in memory, never logged, stored or posted. */
  readonly emails: readonly string[];
}

/**
 * How one change of a branch is recorded. `merge` is a merge the host itself
 * recorded (`pr_merge`, a merge queue). `other` is a kind this code does not
 * know. A created or deleted branch may use an all-zero commit id.
 */
export type BranchChangeKind =
  "created" | "pushed" | "force-pushed" | "deleted" | "merge" | "other";

/** One recorded change of a branch. `actorId` is absent when the host named nobody. */
export interface BranchChange {
  readonly kind: BranchChangeKind;
  readonly actorId?: string;
  /** The commit the branch pointed at before this change. */
  readonly before: Sha;
  /** The commit the branch pointed at after this change. */
  readonly after: Sha;
  readonly at: IsoTime;
}

/**
 * The changes of one branch, newest first.
 * `cutOff` means further changes existed and were not read. That is not an
 * empty list and not a finished one.
 */
export interface BranchHistory {
  readonly changes: readonly BranchChange[];
  readonly cutOff: boolean;
}

/** One file changed by a pull request. */
export interface ChangedFile {
  readonly path: string;
  readonly status: "added" | "modified" | "removed" | "renamed" | "copied" | "other";
  readonly previousPath?: string;
  /** Unified-diff text when the forge includes it. */
  readonly patch?: string;
}

/** What a forge says about later changes to a text, and whether somebody hid it. */
export interface EditState {
  /** Whether the text was changed after it was posted. Undefined: the forge does not tell. */
  readonly edited?: boolean;
  /** The account that changed it last, when the forge names one. Its absence never means "not edited". */
  readonly lastEditor?: Actor | null;
  /** Hidden or collapsed on the forge (spam, outdated, resolved). Undefined: the forge does not tell. */
  readonly minimized?: boolean;
}

/**
 * Whether a text was changed after it was posted: what the forge says, or
 * else whether its two times differ. Undefined when neither tells.
 */
export function wasEdited(text: {
  readonly edited?: boolean;
  readonly createdAt?: string | null;
  readonly updatedAt?: string | null;
}): boolean | undefined {
  if (text.edited !== undefined) return text.edited;
  if (!text.createdAt || !text.updatedAt) return undefined;
  return text.updatedAt !== text.createdAt;
}

/** The account that all of `actors` are, told by its id where it has one; null when they differ or one has no name. */
export function sameActor(actors: readonly (Actor | null)[]): Actor | null {
  const [first = null] = actors;
  const key = (actor: Actor | null): string | undefined => actor?.id ?? actor?.login;
  return actors.every((actor) => actor !== null && key(actor) === key(first)) ? first : null;
}

/** A conversation comment. `body` is untrusted. */
export interface Comment {
  readonly id: string;
  readonly author: Actor;
  readonly body: string;
  readonly createdAt: IsoTime;
  readonly updatedAt?: IsoTime;
  /**
   * Whether the text was changed after it was posted. This is the edit state;
   * `lastEditor` only names who. Undefined: the forge does not report it, and
   * the state is then inferred from the timestamps (`updatedAt` equal to
   * `createdAt` means unedited). With neither, the state is unknown and the
   * comment is never a command.
   */
  readonly edited?: boolean;
  /**
   * The account that last edited the comment, when the forge names one. Null
   * or undefined: no editor is named. That alone NEVER means "not edited": an
   * edit by an account that has since been deleted has no named editor
   * either. An edited comment without a named editor is not a command. See
   * {@link commandAuthors}.
   */
  readonly lastEditor?: Actor | null;
  /** Hidden or collapsed on the forge (spam, outdated, resolved). A minimized comment is never a command. */
  readonly minimized?: boolean;
}

/**
 * The accounts that must ALL be trusted for a comment to count as a command:
 * its author and, when it was edited, its last editor. Returns null when the
 * comment cannot be a command at all: it is minimized, it was edited and the
 * forge names no editor (the editor's account was deleted, or the forge does
 * not report editors), or the forge reports neither `edited` nor `updatedAt`
 * so nobody can tell whether it was edited.
 *
 * Fail closed: the edit state comes from `edited` when the forge reports it
 * and from the timestamps otherwise, never from the absence of an editor. A
 * trusted author's comment edited by anyone else, or by nobody the forge can
 * name, is data, not instruction. An editor without an account id is somebody
 * else, whatever the login.
 */
export function commandAuthors(comment: Comment): readonly Actor[] | null {
  if (comment.minimized === true) return null;
  const editor = comment.lastEditor;
  if (editor !== undefined && editor !== null) {
    return surelySameAccount(editor, comment.author) ? [comment.author] : [comment.author, editor];
  }
  // No editor is named. Only a comment KNOWN to be unedited can be a command:
  // the forge says so, or it reports both timestamps and they agree. When it
  // reports neither, the edit state is unknown and unknown is not "unedited".
  return wasEdited(comment) === false ? [comment.author] : null;
}

/** The text of a submitted review as it is now, with who changed it, from one read. */
export interface ReviewText extends EditState {
  readonly reviewId: string;
  readonly author: Actor | null;
  /** Untrusted. */
  readonly body: string;
}

/** A submitted review. */
export interface Review {
  readonly id: string;
  readonly author: Actor;
  readonly state: "approved" | "changes_requested" | "commented" | "dismissed" | "pending";
  readonly body: string;
  /** The head the review was submitted against, when the forge records it. */
  readonly commit?: Sha;
  readonly submittedAt: IsoTime;
}

/** One dismissal of a submitted review. */
export interface ReviewDismissal {
  readonly reviewId: string;
  /** Who dismissed it, or null when the code host does not say. */
  readonly by: Actor | null;
  /** What the review said before; null when the code host does not say. */
  readonly previous: "approved" | "changes_requested" | "commented" | null;
  /** True when a new commit caused it: the code host did it by rule, whoever it names. */
  readonly stale: boolean;
}

/** One reply in a review thread. `published: false` means only its author can see it. */
export interface ThreadReply extends EditState {
  /** Tells this reply from every other one on the pull request. Absent only when the forge gave none. */
  readonly id?: string;
  /** Null when the forge says there is no author any more: a deleted account, a removed app. A read that failed throws. */
  readonly author: Actor | null;
  readonly body: string;
  readonly published: boolean;
  /** Undefined when the forge gave no time. */
  readonly createdAt?: IsoTime;
}

/**
 * A review thread: a resolvable discussion anchored to code. Normalised from
 * review threads, resolvable discussions, comment threads with a status, and
 * inline comments.
 */
export interface ReviewThread extends EditState {
  readonly id: string;
  readonly resolved: boolean;
  /**
   * Who resolved it last. Null when the forge names nobody (an app, a deleted
   * account). Undefined on an unresolved thread, and where the forge never says.
   */
  readonly resolvedBy?: Actor | null;
  /** The anchored code has since changed. Undefined: the forge does not report it. */
  readonly outdated?: boolean;
  readonly path: string | null;
  readonly line: number | null;
  /** Author of the first comment. */
  readonly author: Actor | null;
  /** Body of the first comment. `edited` and `lastEditor` are about this text. */
  readonly body: string;
  readonly createdAt: IsoTime | null;
  readonly reviewId?: string;
  readonly reviewCommit?: Sha;
  /** The address of the first comment, for people. Absent: the forge names none. */
  readonly url?: string;
  /** Replies after the first comment, oldest first. */
  readonly replies: readonly ThreadReply[];
}

/** Progress of a check. */
export type CheckStatus = "queued" | "in_progress" | "completed";

/** Result of a completed check. `unknown` is never treated as success. */
export type CheckConclusion =
  | "success"
  | "failure"
  | "cancelled"
  | "skipped"
  | "timed_out"
  | "neutral"
  | "action_required"
  | "unknown";

/** One named result at a commit: a check run, a commit status, a pipeline job, a build policy. */
export interface CheckRun {
  /** Why `sourceId` is missing, when the host knows the producer and does not vouch for it. */
  readonly otherWorkflow?: OtherWorkflow;
  readonly name: string;
  readonly status: CheckStatus;
  /** The host says that this unfinished check does not start before somebody allows it. Absent: it does not say so. */
  readonly awaitsPerson?: true;
  readonly conclusion?: CheckConclusion;
  /** The system that produced it, so configuration can ignore ambient checks. */
  readonly source?: string;
  /** The pipeline or workflow run it belongs to, when there is one. */
  readonly pipelineId?: string;
  /** What `Checks.annotations` reads its remarks by. Absent: it has none to read. */
  readonly annotationsId?: string;
  readonly url?: string;
  readonly completedAt?: IsoTime;
  /** The one line the producer shows as its result, where the host gives it. Untrusted text. */
  readonly title?: string;
  /** The commit the result is for. A result for another commit says nothing about the head. */
  readonly headSha?: Sha;
  /** Attempt number of the run at this commit, starting at 1. Only the newest attempt of a name counts. */
  readonly runAttempt?: number;
  readonly createdAt?: IsoTime;
  /** Lets a check that stays `queued` or `in_progress` past an age threshold be reported instead of waited on forever. */
  readonly startedAt?: IsoTime;
  /**
   * Stable identity of the producer (an app or integration id), as opposed to
   * the display `source`. A required check is bound to this identity, not
   * only to `name`: any actor with status permission can post a check with
   * the same name.
   */
  readonly sourceId?: string;
  /** The forge's branch protection requires this check. Undefined: not reported. */
  readonly required?: boolean;
}

/** A remark a check attached to a place in the commit it tested. Untrusted text, not redacted. */
export interface CheckAnnotation {
  /** A path in the repository, as the check wrote it. */
  readonly path: string;
  readonly line?: number;
  readonly level: "failure" | "warning" | "notice" | "unknown";
  readonly title?: string;
  readonly message?: string;
}

/**
 * A result from a commit with another version of its workflow file than the
 * branch it is compared with has now (`Checks.atCommit`), or with one that
 * branch does not have.
 *
 * Invariant: this explains why the result does not count. It is never a reason
 * to count it, so nothing may use `withheldSourceId` as a producer.
 */
export interface OtherWorkflow {
  /** The `sourceId` the result would have. */
  readonly withheldSourceId: string;
  /** The workflow file. Untrusted text; quote it. */
  readonly path: string;
  /** The branch whose version was compared. Absent when a commit was given instead. */
  readonly branch?: string;
  /**
   * Which side changed the file since the two parted. `head`: the commits that
   * were checked, whatever the branch did. `branch`: only the branch. Absent: not known.
   */
  readonly changedBy?: "head" | "branch";
}

/**
 * Reduces check results to the ones that count: for each `(sourceId, name)`
 * only the newest attempt, and only results that state they are for `head`.
 * A result that does not name its commit is NOT current: asking the forge
 * "for `head`" proves nothing about what an adapter, a cache or a reused
 * status actually returned, and a verdict binds to one commit. The key is
 * the stable producer identity `sourceId`, never the display `source`, which
 * anyone posting a status can choose. Pure.
 */
export function currentChecks(checks: readonly CheckRun[], head: Sha): CheckRun[] {
  const newest = new Map<string, CheckRun>();
  for (const check of checks) {
    if (check.headSha === undefined || check.headSha !== head) continue;
    const withheld = check.otherWorkflow?.withheldSourceId ?? null;
    const key = JSON.stringify([check.sourceId ?? null, withheld, check.name]);
    const seen = newest.get(key);
    if (seen === undefined || isNewerCheck(check, seen)) newest.set(key, check);
  }
  return [...newest.values()];
}

function isNewerCheck(candidate: CheckRun, seen: CheckRun): boolean {
  const a = candidate.runAttempt ?? 0;
  const b = seen.runAttempt ?? 0;
  if (a !== b) return a > b;
  return (candidate.createdAt ?? "") >= (seen.createdAt ?? "");
}

/** An issue. Text fields are untrusted. */
export interface Issue {
  readonly ref: IssueRef;
  readonly state: "open" | "closed";
  readonly title: string;
  readonly body: string;
  readonly author: Actor;
  readonly labels: readonly string[];
  readonly createdAt: IsoTime;
  readonly updatedAt?: IsoTime;
}

/** How a pull request is merged. Hail's own branch updates always merge and never rebase. */
export type MergeMethod = "squash" | "merge" | "rebase";

/** Remaining request budget in one rate-limit bucket. */
export interface RateBudget {
  readonly bucket: string;
  readonly remaining: number;
  readonly limit: number;
  readonly resetAt: Date;
}

/**
 * The thread key of a pull request: `<slug>#<n>` on the installation's default
 * forge and `<slug>#<n>@<forgeId>` on any other. This is the only place that
 * rule is applied, so every module produces the same key.
 */
export function threadKeyFor(ref: PrRef | IssueRef, defaultForgeId: string): string {
  return ref.repo.forgeId === defaultForgeId
    ? formatThreadKey(ref.repo.slug, ref.number)
    : formatThreadKey(ref.repo.slug, ref.number, ref.repo.forgeId);
}

/**
 * The concurrency key for a job that concerns a repository rather than one
 * pull request: the slug on the default forge, `<slug>@<forgeId>` elsewhere.
 */
export function repoKeyFor(repo: RepoRef, defaultForgeId: string): string {
  return repo.forgeId === defaultForgeId ? repo.slug : `${repo.slug}@${repo.forgeId}`;
}

/** Parses the key {@link repoKeyFor} builds, or null when it is not a valid one (a thread key is not). */
export function repoRefFromKey(repoKey: string, defaultForgeId: string): RepoRef | null {
  const at = repoKey.indexOf("@");
  const slug = at < 0 ? repoKey : repoKey.slice(0, at);
  const forgeId = at < 0 ? defaultForgeId : repoKey.slice(at + 1);
  return isValidRepoSlug(slug) && isValidForgeId(forgeId) ? { forgeId, slug } : null;
}

/** Parses a thread key back to a pull request reference, or null when it is not a valid key. */
export function prRefFromThreadKey(threadKey: string, defaultForgeId: string): PrRef | null {
  const parsed = parseThreadKey(threadKey);
  if (parsed === null) return null;
  return {
    repo: { forgeId: parsed.forgeId ?? defaultForgeId, slug: parsed.repo },
    number: parsed.number,
  };
}

/** Whether a thread key names a pull request of `repo`: the same slug on the same forge. A key that does not parse does not. */
export function isThreadOf(repo: RepoRef, threadKey: string, defaultForgeId: string): boolean {
  const of = prRefFromThreadKey(threadKey, defaultForgeId)?.repo;
  return of?.slug === repo.slug && of.forgeId === repo.forgeId;
}

import { formatThreadKey, parseThreadKey } from "../../util/threadKey.js";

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
  readonly slug: string;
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
  /** True when the forge marks the account as a bot, app or service account. Undefined: the forge does not say. */
  readonly isBot?: boolean;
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
  readonly mergeCommit?: Sha;
  readonly url: string;
}

/** Whether the pull request can merge, normalised across forges. */
export interface Mergeability {
  /** Content conflict against the base. `unknown` while the forge is still computing. */
  readonly conflicts: "none" | "conflicting" | "unknown";
  /** The head lacks base commits. Undefined: the forge does not report it. */
  readonly behindBase?: boolean;
  /** The forge's own protection verdict. Advisory: Hail's gate decides. */
  readonly hostVerdict?: "clean" | "blocked" | "unstable" | "unknown";
  /** Raw forge value, for logs and notices only. */
  readonly raw?: string;
}

/** The forge's overall approval verdict for a pull request. */
export type ApprovalState = "approved" | "changes_requested" | "review_required" | "none";

/** One approver's current position (a review, an approval, a vote). */
export interface ApprovalRecord {
  readonly approver: Actor;
  readonly state: "approved" | "changes_requested";
  /** The commit the approval applied to, when the forge records it. Without it the approval binds to nothing. */
  readonly commit?: Sha;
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

/** One file changed by a pull request. */
export interface ChangedFile {
  readonly path: string;
  readonly status: "added" | "modified" | "removed" | "renamed" | "copied" | "other";
  readonly previousPath?: string;
  /** Unified-diff text when the forge includes it. */
  readonly patch?: string;
}

/** A conversation comment. `body` is untrusted. */
export interface Comment {
  readonly id: string;
  readonly author: Actor;
  readonly body: string;
  readonly createdAt: IsoTime;
  readonly updatedAt?: IsoTime;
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

/** One reply in a review thread. `published: false` means only its author can see it. */
export interface ThreadReply {
  readonly author: Actor | null;
  readonly body: string;
  readonly published: boolean;
}

/**
 * A review thread: a resolvable discussion anchored to code. Normalised from
 * review threads, resolvable discussions, comment threads with a status, and
 * inline comments.
 */
export interface ReviewThread {
  readonly id: string;
  readonly resolved: boolean;
  /** The anchored code has since changed. Undefined: the forge does not report it. */
  readonly outdated?: boolean;
  readonly path: string | null;
  readonly line: number | null;
  /** Author of the first comment. */
  readonly author: Actor | null;
  /** Body of the first comment. */
  readonly body: string;
  readonly createdAt: IsoTime | null;
  readonly reviewId?: string;
  readonly reviewCommit?: Sha;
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
  readonly name: string;
  readonly status: CheckStatus;
  readonly conclusion?: CheckConclusion;
  /** The system that produced it, so configuration can ignore ambient checks. */
  readonly source?: string;
  /** The pipeline or workflow run it belongs to, when there is one. */
  readonly pipelineId?: string;
  readonly url?: string;
  readonly completedAt?: IsoTime;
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

/** Parses a thread key back to a pull request reference, or null when it is not a valid key. */
export function prRefFromThreadKey(threadKey: string, defaultForgeId: string): PrRef | null {
  const parsed = parseThreadKey(threadKey);
  if (parsed === null) return null;
  return {
    repo: { forgeId: parsed.forgeId ?? defaultForgeId, slug: parsed.repo },
    number: parsed.number,
  };
}

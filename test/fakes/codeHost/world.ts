import { HostError, RateLimited } from "../../../src/forge/types.js";
import type { BodyRevision } from "../../../src/forge/types.js";
import type {
  Actor,
  ChangedFile,
  CheckAnnotation,
  CheckRun,
  Comment,
  ForgeCapabilities,
} from "../../../src/forge/types.js";
import type {
  ForgeKind,
  Issue,
  MergeQueueEntry,
  Mergeability,
  QueueRemoval,
} from "../../../src/forge/types.js";
import type {
  HostErrorKind,
  BrokenOffJob,
  PipelineRun,
  PrRef,
  PrSize,
  PullRequest,
} from "../../../src/forge/types.js";
import type {
  RateBudget,
  RepoRef,
  RequiredChecks,
  EditState,
  Review,
  ReviewDismissal,
  ReviewThread,
  Sha,
  Target,
} from "../../../src/forge/types.js";

/** Every operation of the fake, named `<service>.<method>`. Failure injection and the call log use these names. */
export type FakeOp =
  | `prs.${"get" | "list" | "mergeability" | "behindBase" | "closes" | "size" | "files" | "commits" | "mergedWith" | "mergedInto" | "diff" | "create" | "update" | "setDraft" | "merge"}`
  | `comments.${"post" | "list" | "get"}`
  | `labels.${"list" | "add" | "remove" | "ensure" | "find"}`
  | `reviews.${"list" | "texts" | "dismissals" | "approve" | "approvals" | "requestReview"}`
  | `threads.${"list" | "reply" | "setResolved"}`
  | "checks.atCommit"
  | "checks.ownSource"
  | "checks.publishOwn"
  | "checks.annotations"
  | "checks.requiredFor"
  | `repo.${"stableId" | "isPublic" | "defaultBranch" | "branchHead" | "fileAt" | "deleteBranch"}`
  | `identity.${"whoami" | "account" | "gitCredentials" | "pushCredentials" | "rateBudget"}`
  | `issues.${"get" | "list" | "create" | "update"}`
  | `issueParts.${"create" | "findByMarker" | "link" | "close"}`
  | "branchSync.updateFromBase"
  | `graph.${"behindBy" | "isAncestor" | "commit" | "changedFiles"}`
  | `ci.${"list" | "failedLog" | "brokenOff"}`
  | "ciReruns.rerun"
  | `mergeQueue.${"enabledFor" | "entry" | "enqueue" | "dequeue" | "lastRemoval" | "line" | "builtOn"}`
  | `editHistory.${"lastEditors" | "bodyHistory" | "labelAddedAt" | "labelAppliedBy"}`;

/** Operations that change forge state. Everything else is a read. */
export const WRITE_OPS: ReadonlySet<FakeOp> = new Set<FakeOp>([
  "prs.create",
  "prs.update",
  "prs.setDraft",
  "prs.merge",
  "comments.post",
  "checks.publishOwn",
  "labels.add",
  "labels.remove",
  "labels.ensure",
  "reviews.approve",
  "reviews.requestReview",
  "threads.reply",
  "threads.setResolved",
  "repo.deleteBranch",
  "identity.pushCredentials",
  "issues.create",
  "issues.update",
  "issueParts.create",
  "issueParts.link",
  "issueParts.close",
  "branchSync.updateFromBase",
  "ciReruns.rerun",
  "mergeQueue.enqueue",
  "mergeQueue.dequeue",
]);

/** One recorded call, in the order the code under test made it. */
export interface FakeCall {
  readonly op: FakeOp;
  readonly args: readonly unknown[];
  /** True when an injected failure was thrown instead of running the operation. */
  readonly failed: boolean;
}

/** Which calls an injected failure applies to. */
export type FailureMatch = FakeOp | "reads" | "writes" | "*";

interface Injection {
  readonly match: FailureMatch;
  readonly make: () => Error;
  /** Remaining uses; `Infinity` for a standing failure. */
  left: number;
}

/** The fake's record of one pull request. */
export interface PrRecord {
  pr: PullRequest;
  files: ChangedFile[];
  diff: string | null;
  size: PrSize | null;
  mergeability: Mergeability;
  /** Whether the base has commits the head lacks, whatever `mergeability` says about it. */
  behindBase: boolean;
  /** A scripted policy refusal: merge throws `not_mergeable` with this reason. */
  mergeBlock: string | null;
  reviews: Review[];
  /** Who changed a review's text, by review id. Without an entry nobody did. */
  reviewEdits: Map<string, EditState>;
  dismissals: ReviewDismissal[];
  threads: ReviewThread[];
  queue: MergeQueueEntry | null;
  /** The commit the queue built for the entry; null while there is none. */
  queueCommit: Sha | null;
  /** What `mergeQueue.lastRemoval` answers; set it with the test. */
  queueRemoval: QueueRemoval | null;
  /** Every version of the body, newest first; the last one is the author's. */
  bodies: BodyRevision[];
  titleEditor: Actor | null;
  labelAddedAt: Map<string, string>;
  /** Who added each label that is on the pull request now. */
  labelAddedBy: Map<string, Actor>;
  /** The forge demands an approval before merging (drives `review_required`). */
  reviewRequired: boolean;
}

/** The fake's record of one issue. */
export interface IssueRecord {
  issue: Issue;
}

/** The fake's record of one repository. */
export interface RepoRecord {
  /** The immutable id, invented when the repository is added. */
  readonly id: string;
  readonly slug: string;
  /** True until a test makes the repository private. */
  isPublic: boolean;
  defaultBranch: string;
  readonly branches: Map<string, Sha>;
  /** Texts by `<commit>:<path>`. */
  readonly files: Map<string, string>;
  readonly labelDefs: Map<string, { color: string; description?: string }>;
  readonly prs: Map<number, PrRecord>;
  readonly issues: Map<number, IssueRecord>;
  readonly comments: Map<string, Comment[]>;
  readonly checks: Map<Sha, CheckRun[]>;
  /** What each branch requires; a branch without an entry requires nothing. */
  readonly requiredChecks: Map<string, RequiredChecks>;
  /** Remarks by `CheckRun.annotationsId`. */
  readonly annotations: Map<string, readonly CheckAnnotation[]>;
  readonly commits: Map<
    Sha,
    { parents: readonly Sha[]; committedAt: string; accountIds?: readonly string[] }
  >;
  readonly behind: Map<string, number>;
  readonly compare: Map<string, ChangedFile[]>;
  readonly pipelines: PipelineRun[];
  readonly pipelineLogs: Map<string, string>;
  readonly brokenOffJobs: Map<string, readonly BrokenOffJob[]>;
  readonly queueBranches: Set<string>;
  /** The pull requests in the queue, in order. */
  readonly queueOrder: number[];
  /** The list of entries comes back cut off. */
  queueCut: boolean;
  nextNumber: number;
}

/** Fixed facts about the fake instance. */
export interface WorldConfig {
  readonly kind: ForgeKind;
  readonly forgeId: string;
  readonly instance: string;
  readonly capabilities: ForgeCapabilities;
  readonly bot: Actor;
  readonly operator: Actor;
  readonly webhookSecret: string;
  /** Ids of the accounts the host says may approve. For any other it does not say. */
  readonly mayApprove: readonly string[];
  /** Whether a read of a pull request says that it is in the merge queue. */
  readonly pullSaysQueued: boolean;
}

/**
 * The in-memory forge behind `FakeCodeHost`: state, a deterministic clock,
 * the call log and failure injection. Every service method passes through
 * {@link World.enter} first, so an injected failure always wins over state
 * and every call is recorded exactly once.
 */
export class World {
  readonly repos = new Map<string, RepoRecord>();
  readonly calls: FakeCall[] = [];
  /** The accounts the forge shows, by id. */
  readonly accounts = new Map<string, Actor>();
  budgets: RateBudget[] = [];
  private injections: Injection[] = [];
  private counter = 0;
  private tick = 0;

  constructor(
    readonly config: WorldConfig,
    private readonly clockNow?: () => Date,
  ) {}

  /** The current time. Without an injected clock each call is one second later than the last, so order is stable. */
  now(): string {
    if (this.clockNow !== undefined) return this.clockNow().toISOString();
    this.tick += 1;
    return new Date(Date.UTC(2026, 0, 1) + this.tick * 1000).toISOString();
  }

  /** A fresh opaque id. */
  nextId(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${String(this.counter)}`;
  }

  /** A fresh 40-character lower-case hex commit id. */
  nextSha(): Sha {
    this.counter += 1;
    return `f${this.counter.toString(16).padStart(39, "0")}`;
  }

  /** Records the call and throws the first matching injected failure. */
  enter(op: FakeOp, ...args: readonly unknown[]): void {
    const isWrite = WRITE_OPS.has(op);
    const hit = this.injections.find(
      (entry) =>
        entry.match === "*" ||
        entry.match === op ||
        (entry.match === "writes" && isWrite) ||
        (entry.match === "reads" && !isWrite),
    );
    this.calls.push({ op, args: structuredClone(args), failed: hit !== undefined });
    if (hit === undefined) return;
    hit.left -= 1;
    if (hit.left <= 0) this.injections = this.injections.filter((entry) => entry !== hit);
    throw hit.make();
  }

  /** Queues a failure for the next `times` matching calls. */
  inject(match: FailureMatch, make: () => Error, times: number): void {
    this.injections.push({ match, make, left: times });
  }

  /** Removes every pending injected failure. */
  clearInjections(): void {
    this.injections = [];
  }

  /** The repository, or `not_found` exactly as a forge answers for a missing or hidden one. */
  repo(ref: RepoRef): RepoRecord {
    if (ref.forgeId !== this.config.forgeId) {
      throw new HostError("not_found", `forge ${ref.forgeId} is not this instance`, 404);
    }
    const record = this.repos.get(ref.slug);
    if (record === undefined) throw new HostError("not_found", `no repository ${ref.slug}`, 404);
    return record;
  }

  /** The pull request record, or `not_found`. */
  pr(ref: PrRef): PrRecord {
    const record = this.repo(ref.repo).prs.get(ref.number);
    if (record === undefined) {
      throw new HostError(
        "not_found",
        `no pull request ${ref.repo.slug}#${String(ref.number)}`,
        404,
      );
    }
    return record;
  }

  /**
   * The pull request as the forge reports it now: the stored facts plus the
   * ones derived from other state (who last edited the body, queue membership).
   * A forge without edit history leaves `bodyLastEditor` undefined, which
   * callers must treat as "body not trusted".
   */
  prView(record: PrRecord): PullRequest {
    const caps = this.config.capabilities;
    return copy({
      ...record.pr,
      ...(caps.editHistory ? { bodyLastEditor: lastEditorOf(record) } : {}),
      ...(caps.mergeQueue && this.config.pullSaysQueued
        ? { inMergeQueue: record.queue !== null }
        : {}),
    });
  }

  /** The issue record, or `not_found`. */
  issue(ref: { repo: RepoRef; number: number }): IssueRecord {
    const record = this.repo(ref.repo).issues.get(ref.number);
    if (record === undefined) {
      throw new HostError("not_found", `no issue ${ref.repo.slug}#${String(ref.number)}`, 404);
    }
    return record;
  }

  /** The label list a target carries (the live array). Throws `not_found` for a missing target. */
  labelsOf(target: Target): { get(): readonly string[]; set(next: string[]): void } {
    if (target.kind === "pr") {
      const record = this.pr(target);
      return {
        get: () => record.pr.labels,
        set: (next) => {
          record.pr = { ...record.pr, labels: next, updatedAt: this.now() };
        },
      };
    }
    const record = this.issue(target);
    return {
      get: () => record.issue.labels,
      set: (next) => {
        record.issue = { ...record.issue, labels: next, updatedAt: this.now() };
      },
    };
  }

  /** On an issue a plain number, as on a real host: the builder stores the id of its question. */
  commentId(target: Target): string {
    const id = this.nextId("comment");
    return target.kind === "issue" ? id.replace(/^comment-/u, "") : id;
  }

  /** The comment list of a target (the live array). Throws `not_found` for a missing target. */
  commentsOf(target: Target): Comment[] {
    const repo = this.repo(target.repo);
    if (target.kind === "pr") this.pr(target);
    else this.issue(target);
    const key = `${target.kind}#${String(target.number)}`;
    let list = repo.comments.get(key);
    if (list === undefined) {
      list = [];
      repo.comments.set(key, list);
    }
    return list;
  }

  /** The actor behind an identity. */
  actor(as: "bot" | "operator" | undefined): Actor {
    return as === "operator" ? this.config.operator : this.config.bot;
  }
}

/** Builds the error a forge adapter throws for a failure kind; `rate_limited` becomes a {@link RateLimited}. */
export function hostFailure(kind: HostErrorKind, resetAt?: Date): Error {
  if (kind === "rate_limited") {
    return new RateLimited(
      "injected rate limit",
      "primary",
      resetAt ?? new Date(Date.UTC(2099, 0, 1)),
    );
  }
  const status: Partial<Record<HostErrorKind, number>> = {
    not_found: 404,
    forbidden: 403,
    validation: 422,
    transient: 503,
    conflict: 409,
    head_moved: 409,
    not_mergeable: 405,
  };
  return new HostError(kind, `injected ${kind}`, status[kind]);
}

/** Who last changed the body, or null when nobody did. */
export function lastEditorOf({ bodies }: Pick<PrRecord, "bodies">): Actor | null {
  return bodies.length > 1 ? (bodies[0]?.editor ?? null) : null;
}

/** A deep copy, so a caller can never change the fake's state through a returned value. */
export function copy<T>(value: T): T {
  return structuredClone(value);
}

/**
 * Wraps a service so a failure thrown inside a method always arrives as a
 * rejected promise, never as a synchronous throw. Methods named in
 * `syncMethods` are left as they are.
 */
export function settled<T extends object>(service: T, syncMethods: readonly string[] = []): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(service)) {
    if (typeof value !== "function" || syncMethods.includes(key)) {
      out[key] = value;
      continue;
    }
    const method = value as (...args: unknown[]) => unknown;
    out[key] = (...args: unknown[]) =>
      new Promise((resolve) => {
        resolve(method(...args));
      });
  }
  return out as T;
}

/** A pull request record with nothing attached: mergeable, no files, last edited by its author. */
export function newPrRecord(pr: PullRequest, at: string): PrRecord {
  return {
    pr,
    files: [],
    diff: null,
    size: null,
    mergeability: { conflicts: "none", hostVerdict: "clean" },
    behindBase: false,
    mergeBlock: null,
    reviews: [],
    reviewEdits: new Map(),
    dismissals: [],
    threads: [],
    queue: null,
    queueCommit: null,
    queueRemoval: null,
    bodies: [{ body: pr.body, editor: pr.author, editedAt: at }],
    titleEditor: pr.author,
    labelAddedAt: new Map(pr.labels.map((label) => [label, at])),
    labelAddedBy: new Map(pr.labels.map((label) => [label, pr.author])),
    reviewRequired: false,
  };
}

/** An empty repository record with only its default branch. */
export function newRepoRecord(slug: string, defaultBranch: string, head: Sha): RepoRecord {
  return {
    id: `id-of-${slug.toLowerCase()}`,
    slug,
    isPublic: true,
    defaultBranch,
    branches: new Map([[defaultBranch, head]]),
    files: new Map(),
    labelDefs: new Map(),
    prs: new Map(),
    issues: new Map(),
    comments: new Map(),
    checks: new Map(),
    requiredChecks: new Map(),
    annotations: new Map(),
    commits: new Map(),
    behind: new Map(),
    compare: new Map(),
    pipelines: [],
    pipelineLogs: new Map(),
    brokenOffJobs: new Map(),
    queueBranches: new Set(),
    queueOrder: [],
    queueCut: false,
    nextNumber: 1,
  };
}

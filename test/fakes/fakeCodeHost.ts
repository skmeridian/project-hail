import type { IssueSource } from "../../src/forge/types.js";
import { RateLimited } from "../../src/forge/types.js";
import type { Actor, EditState, BranchSync, ChangedFile, CheckRun } from "../../src/forge/types.js";
import type {
  BrokenOffJob,
  CheckAnnotation,
  Checks,
  CiPipelines,
  CiReruns,
} from "../../src/forge/types.js";
import type { CodeHost, Comment, Comments } from "../../src/forge/types.js";
import type { EditHistory, ForgeCapabilities, ForgeKind } from "../../src/forge/types.js";
import type {
  HostErrorKind,
  Identity,
  Issue,
  IssueParts,
  Issues,
  Labels,
} from "../../src/forge/types.js";
import { withoutUndefined } from "../../src/forge/github/json.js";
import type {
  MergeQueue,
  MergeQueueEntry,
  Mergeability,
  QueueRemoval,
} from "../../src/forge/types.js";
import type { NormalisedEvent, PermissionLookup, PipelineRun } from "../../src/forge/types.js";
import type { PrRef, PrSize } from "../../src/forge/types.js";
import type { PullRequest, PullRequests, RateBudget, RepoGraph } from "../../src/forge/types.js";
import type {
  RepoMeta,
  RepoRef,
  RequiredChecks,
  Review,
  ReviewThread,
  ReviewThreads,
} from "../../src/forge/types.js";
import type { Reviews, Sha, Target, WebhookHeaders, WebhookSource } from "../../src/forge/types.js";
import { assertMayLeave } from "../../src/util/sendCheck.js";
import { fakeBranchSync, fakeMergeQueue, fakePullRequests } from "./codeHost/prServices.js";
import { queueLast } from "./codeHost/prServices.js";
import { fakeReviewThreads, fakeReviews } from "./codeHost/prServices.js";
import {
  FAKE_WEBHOOK_HEADER,
  fakeChecks,
  fakeCiPipelines,
  fakeCiReruns,
} from "./codeHost/repoServices.js";
import { fakeComments, fakeEditHistory, fakeIdentity } from "./codeHost/repoServices.js";
import { fakeIssueParts, fakeIssues, fakeLabels, fakeRepoGraph } from "./codeHost/repoServices.js";
import { fakeRepoMeta, fakeWebhookSource } from "./codeHost/repoServices.js";
import { FULL_CAPABILITIES, asActor } from "./codeHost/options.js";
import type { FakeCodeHostOptions, SeedPr } from "./codeHost/options.js";
import { WRITE_OPS, World, copy, hostFailure } from "./codeHost/world.js";
import { newPrRecord, newRepoRecord } from "./codeHost/world.js";
import type { FailureMatch, FakeCall, FakeOp, RepoRecord } from "./codeHost/world.js";

export { FAKE_WEBHOOK_HEADER } from "./codeHost/repoServices.js";
export { FULL_CAPABILITIES } from "./codeHost/options.js";
export type { FakeCodeHostOptions, SeedPr } from "./codeHost/options.js";
export type { FailureMatch, FakeCall, FakeOp } from "./codeHost/world.js";

/** Fields of a queue entry to change; undefined removes one. */
export type QueueEntryChange = {
  readonly [K in keyof MergeQueueEntry]?: MergeQueueEntry[K] | undefined;
};

/** The optional members of `CodeHost`. */
export type OptionalService =
  "labels" | "issues" | "branchSync" | "graph" | "ci" | "ciReruns" | "mergeQueue" | "editHistory";

/**
 * A complete in-memory {@link CodeHost}. Tests seed state with the `add…` and
 * `set…` methods (which are not recorded), run the code under test against
 * the `CodeHost` members (every call is recorded in `calls`), and can make
 * any operation fail with `fail` or `rateLimit`.
 *
 * It keeps the contract's promises so pipeline tests can rely on them: reads
 * throw `HostError` rather than guess, merge and approve enforce the expected
 * head, label writes are idempotent, and returned values are copies.
 */
export class FakeCodeHost implements CodeHost {
  readonly kind: ForgeKind;
  readonly forgeId: string;
  readonly instance: string;
  readonly capabilities: ForgeCapabilities;
  readonly prs: PullRequests;
  readonly comments: Comments;
  readonly reviews: Reviews;
  readonly threads: ReviewThreads;
  readonly checks: Checks;
  readonly repo: RepoMeta;
  readonly identity: Identity;
  readonly webhooks: WebhookSource;
  readonly labels?: Labels;
  readonly issues?: Issues;
  readonly branchSync?: BranchSync;
  readonly graph?: RepoGraph;
  readonly ci?: CiPipelines;
  readonly ciReruns?: CiReruns;
  readonly mergeQueue?: MergeQueue;
  readonly editHistory?: EditHistory;
  readonly issueParts?: IssueParts;
  readonly issueSource?: IssueSource;
  readonly permissionLookup?: PermissionLookup;
  /** What `writeSpacing` answers. */
  spacing = 0;
  readonly writeSpacing = (): number => this.spacing;
  private readonly world: World;

  constructor(options: FakeCodeHostOptions = {}) {
    this.kind = options.kind ?? "github";
    this.forgeId = options.forgeId ?? "main";
    this.instance = options.instance ?? "https://forge.example";
    this.capabilities = { ...FULL_CAPABILITIES, ...options.capabilities };
    const world = new World(
      {
        kind: this.kind,
        forgeId: this.forgeId,
        instance: this.instance,
        capabilities: this.capabilities,
        bot: {
          login: options.botLogin ?? "hail-bot[bot]",
          isBot: true,
          ...(options.botId === undefined ? {} : { id: options.botId }),
        },
        operator: { login: options.operatorLogin ?? "olivia-operator", isBot: false },
        webhookSecret: options.webhookSecret ?? "fake-webhook-secret",
        mayApprove: options.mayApprove ?? [],
        pullSaysQueued: options.pullSaysQueued ?? false,
      },
      options.now,
    );
    this.world = world;
    this.prs = fakePullRequests(world);
    this.comments = fakeComments(world);
    this.reviews = fakeReviews(world, options.services?.reviewTexts);
    this.threads = fakeReviewThreads(world);
    this.checks = fakeChecks(world);
    this.repo = fakeRepoMeta(world, options.cloneUrl);
    this.identity = fakeIdentity(world);
    this.webhooks = fakeWebhookSource(world);
    if (this.capabilities.labels) this.labels = fakeLabels(world);
    if (this.capabilities.branchSync) this.branchSync = fakeBranchSync(world);
    if (this.capabilities.mergeQueue) this.mergeQueue = fakeMergeQueue(world);
    if (this.capabilities.editHistory) this.editHistory = fakeEditHistory(world);
    if (this.capabilities.issueParts) this.issueParts = fakeIssueParts(world);
    if (options.services?.issues !== false) this.issues = fakeIssues(world);
    if (options.services?.graph !== false) this.graph = fakeRepoGraph(world);
    if (options.services?.ci !== false) this.ci = fakeCiPipelines(world);
    if (options.services?.ciReruns !== false) this.ciReruns = fakeCiReruns(world);
    if (options.permissionLookup !== undefined) this.permissionLookup = options.permissionLookup;
    if (options.issueSource !== undefined) this.issueSource = options.issueSource;
    this.sendInTurn();
  }

  /** What happens while the next write waits for its turn, by operation. */
  private readonly waits = new Map<FakeOp, () => unknown>();
  /** What happens as soon as the next write left, by operation. */
  private readonly sending = new Map<FakeOp, () => unknown>();

  /** Stands around every write while it is set, so that a test can lose one before or after it is made. */
  around: ((make: () => Promise<unknown>) => Promise<unknown>) | null = null;

  /** Runs `change` once, while the next `op` waits for its turn behind other writes. */
  whileWaiting(op: FakeOp, change: () => unknown): void {
    this.waits.set(op, change);
  }

  /** Runs `change` once, right after the last check of the next `op`: its request is on the way. */
  whenSent(op: FakeOp, change: () => unknown): void {
    this.sending.set(op, change);
  }

  /** Every write waits for its turn and is then asked about once more, as in a real adapter. */
  private sendInTurn(): void {
    for (const op of WRITE_OPS) {
      const [name, method] = op.split(".") as [string, string];
      const service = Reflect.get(this, name) as Record<string, unknown> | undefined;
      const write = service?.[method];
      if (service === undefined || typeof write !== "function") continue;
      service[method] = async (...args: unknown[]): Promise<unknown> => {
        const change = this.waits.get(op);
        this.waits.delete(op);
        await change?.();
        await assertMayLeave();
        const after = this.sending.get(op);
        this.sending.delete(op);
        await after?.();
        const make = async (): Promise<unknown> =>
          (await Reflect.apply(write, service, args)) as unknown;
        return this.around === null ? make() : this.around(make);
      };
    }
  }

  // ---- seeding (not recorded as calls) ----

  /** A reference to a repository on this instance. */
  repoRef(slug = "octo-org/widgets"): RepoRef {
    return { forgeId: this.forgeId, slug };
  }

  /** Adds a repository (or returns the existing one) with a default branch. */
  addRepo(slug = "octo-org/widgets", options: { defaultBranch?: string } = {}): RepoRef {
    this.ensureRepo(slug, options.defaultBranch);
    return this.repoRef(slug);
  }

  /** Adds a pull request, creating its repository and branches as needed, and returns it as the forge would. */
  addPr(seed: SeedPr = {}): PullRequest {
    const world = this.world;
    const repo = this.ensureRepo(seed.slug ?? "octo-org/widgets");
    const number = seed.number ?? repo.nextNumber;
    repo.nextNumber = Math.max(repo.nextNumber, number + 1);
    const headBranch = seed.headBranch ?? `feature/change-${String(number)}`;
    const baseBranch = seed.baseBranch ?? repo.defaultBranch;
    const headSha = seed.headSha ?? world.nextSha();
    if (!repo.branches.has(baseBranch)) repo.branches.set(baseBranch, world.nextSha());
    const state = seed.state ?? "open";
    if (seed.headIsFork !== true && state === "open") repo.branches.set(headBranch, headSha);
    const author = asActor(seed.author ?? "alice");
    const at = world.now();
    const ref: PrRef = { repo: this.repoRef(repo.slug), number };
    const pr: PullRequest = {
      ref,
      hostId: world.nextId("pr"),
      state,
      draft: seed.draft ?? false,
      title: seed.title ?? "Add a widget",
      body: seed.body ?? "",
      author,
      headBranch,
      headSha,
      headIsFork: seed.headIsFork ?? false,
      baseBranch,
      labels: [...(seed.labels ?? [])],
      ...(seed.autoMerge === undefined ? {} : { autoMerge: seed.autoMerge }),
      ...(seed.maintainerCanModify === undefined
        ? {}
        : { maintainerCanModify: seed.maintainerCanModify }),
      requestedReviewers: (seed.requestedReviewers ?? []).map((login) => ({ login })),
      updatedAt: at,
      ...(state === "merged" ? { mergedAt: at, mergeCommit: world.nextSha() } : {}),
      url: `${this.instance}/${repo.slug}/pulls/${String(number)}`,
    };
    repo.prs.set(number, { ...newPrRecord(pr, at), files: [...(seed.files ?? [])] });
    return this.world.prView(this.world.pr(ref));
  }

  /** Adds an issue. */
  addIssue(
    seed: Partial<Omit<Issue, "ref" | "author">> & {
      slug?: string;
      author?: string;
      number?: number;
    } = {},
  ): Issue {
    const repo = this.ensureRepo(seed.slug ?? "octo-org/widgets");
    const number = seed.number ?? repo.nextNumber;
    repo.nextNumber = Math.max(repo.nextNumber, number + 1);
    const issue: Issue = {
      ref: { repo: this.repoRef(repo.slug), number },
      state: seed.state ?? "open",
      title: seed.title ?? "Widgets need a colour",
      body: seed.body ?? "",
      author: { login: seed.author ?? "alice" },
      labels: [...(seed.labels ?? [])],
      createdAt: seed.createdAt ?? this.world.now(),
    };
    repo.issues.set(number, { issue });
    return copy(issue);
  }

  /** Adds a comment as if an account had written it on the forge. */
  addComment(target: Target, author: string | Actor, body: string): Comment {
    const comment: Comment = {
      id: this.world.commentId(target),
      author: asActor(author),
      body,
      createdAt: this.world.now(),
      // Known unedited: a comment whose edit state is unknown is never a command.
      edited: false,
      ...(this.capabilities.editHistory ? { lastEditor: null } : {}),
    };
    this.world.commentsOf(target).push(comment);
    return copy(comment);
  }

  /**
   * Changes a comment as an account would on the forge: a new body (recorded
   * as an edit by `editor`, where the forge has edit history) or minimizing it.
   * An edited or minimized comment must no longer count as a command.
   */
  editComment(
    target: Target,
    commentId: string,
    change: { body?: string; editor?: string | Actor; minimized?: boolean },
  ): Comment {
    const list = this.world.commentsOf(target);
    const index = list.findIndex((entry) => entry.id === commentId);
    const current = list[index];
    if (current === undefined) throw new Error(`no comment ${commentId} to edit`);
    const edited = change.body !== undefined;
    const next: Comment = {
      ...current,
      ...(edited ? { body: change.body, updatedAt: this.world.now(), edited: true } : {}),
      ...(edited && this.capabilities.editHistory
        ? { lastEditor: asActor(change.editor ?? current.author) }
        : {}),
      ...(change.minimized === undefined ? {} : { minimized: change.minimized }),
    };
    list[index] = next;
    return copy(next);
  }

  /** Deletes a comment as an account would on the forge. */
  deleteComment(target: Target, commentId: string): void {
    const list = this.world.commentsOf(target);
    const index = list.findIndex((entry) => entry.id === commentId);
    if (index < 0) throw new Error(`no comment ${commentId} to delete`);
    list.splice(index, 1);
  }

  /** Adds a submitted review. Without a `commit` it is bound to the current head. */
  addReview(
    pr: PrRef,
    seed: { author: string | Actor; state: Review["state"]; body?: string; commit?: Sha },
  ): Review {
    const record = this.world.pr(pr);
    const review: Review = {
      id: this.world.nextId("review"),
      author: asActor(seed.author),
      state: seed.state,
      body: seed.body ?? "",
      commit: seed.commit ?? record.pr.headSha,
      submittedAt: this.world.now(),
    };
    record.reviews.push(review);
    return copy(review);
  }

  /** Changes the text of a review, or hides it, as an account would on the forge. */
  editReview(pr: PrRef, id: string, change: EditState & { readonly body?: string }): void {
    const { reviews, reviewEdits } = this.world.pr(pr);
    const index = reviews.findIndex((review) => review.id === id);
    const review = reviews[index];
    if (review === undefined) throw new Error(`no review ${id}`);
    const { body = review.body, ...state } = change;
    reviews[index] = { ...review, body };
    reviewEdits.set(id, state);
  }

  /** Dismisses a review, as `by` or, with `stale`, as the code host does it after a push. */
  dismissReview(pr: PrRef, id: string, by: Actor | null, options: { stale?: boolean } = {}): void {
    const record = this.world.pr(pr);
    const index = record.reviews.findIndex((review) => review.id === id);
    const review = record.reviews[index];
    if (review === undefined) throw new Error(`no review ${id}`);
    const previous =
      review.state === "pending" || review.state === "dismissed" ? null : review.state;
    record.reviews[index] = { ...review, state: "dismissed" };
    record.dismissals.push({ reviewId: id, by, previous, stale: options.stale ?? false });
  }

  /** Adds a review thread, unresolved and never edited unless stated. */
  addThread(
    pr: PrRef,
    seed: Partial<Omit<ReviewThread, "id" | "author">> & { author?: string | Actor } = {},
  ): ReviewThread {
    const thread: ReviewThread = {
      id: this.world.nextId("thread"),
      resolved: seed.resolved ?? false,
      path: seed.path ?? "src/widget.ts",
      line: seed.line ?? 1,
      author: asActor(seed.author ?? "bob"),
      body: seed.body ?? "Please rename this.",
      createdAt: seed.createdAt ?? this.world.now(),
      replies: (seed.replies ?? []).map((reply) => ({
        ...{ id: this.world.nextId("reply"), edited: false },
        ...reply,
      })),
      edited: seed.edited ?? false,
      ...(seed.lastEditor === undefined ? {} : { lastEditor: seed.lastEditor }),
      ...(seed.minimized === undefined ? {} : { minimized: seed.minimized }),
      ...(seed.resolvedBy === undefined ? {} : { resolvedBy: seed.resolvedBy }),
      ...(seed.outdated === undefined ? {} : { outdated: seed.outdated }),
      ...(seed.url === undefined ? {} : { url: seed.url }),
      ...(seed.reviewId === undefined ? {} : { reviewId: seed.reviewId }),
      ...(seed.reviewCommit === undefined ? {} : { reviewCommit: seed.reviewCommit }),
    };
    this.world.pr(pr).threads.push(thread);
    return copy(thread);
  }

  /** Changes a thread on the forge, as people there do: resolves it, opens it or adds replies. */
  changeThread(pr: PrRef, id: string, change: Partial<Omit<ReviewThread, "id">>): void {
    const { threads } = this.world.pr(pr);
    const index = threads.findIndex((thread) => thread.id === id);
    const current = threads[index];
    if (current === undefined) throw new Error(`no thread ${id} to change`);
    threads[index] = { ...current, ...change };
  }

  /** Sets or replaces one check result at a commit (latest per name wins, as on a forge). */
  setCheck(repo: RepoRef, sha: Sha, run: CheckRun): void {
    const checks = this.world.repo(repo).checks;
    const others = (checks.get(sha) ?? []).filter((entry) => entry.name !== run.name);
    checks.set(sha, [...others, { headSha: sha, ...run }]);
  }

  /** Sets the remarks of the check result with this `CheckRun.annotationsId`. */
  setAnnotations(repo: RepoRef, id: string, annotations: readonly CheckAnnotation[]): void {
    this.world.repo(repo).annotations.set(id, annotations);
  }

  /** Sets what the forge answers when asked which checks a branch requires. */
  setRequiredChecks(repo: RepoRef, branch: string, required: RequiredChecks): void {
    this.world.repo(repo).requiredChecks.set(branch, required);
  }

  /** A label the repository offers, whether a pull request carries it or not. */
  addLabel(repo: RepoRef, name: string): void {
    this.world.repo(repo).labelDefs.set(name, { color: "ededed" });
  }

  /** An account the forge shows when asked for its id. */
  addAccount(actor: Actor & { readonly id: string }): void {
    this.world.accounts.set(actor.id, actor);
  }

  /** Simulates a push to the pull request branch: the head moves and earlier verdicts no longer apply to it. */
  pushHead(
    pr: PrRef,
    sha?: Sha,
    commit: { parents?: readonly Sha[]; accountIds?: readonly string[] } = {},
  ): Sha {
    const record = this.world.pr(pr);
    const head = sha ?? this.world.nextSha();
    const repo = this.world.repo(pr.repo);
    repo.commits.set(head, {
      parents: [record.pr.headSha],
      committedAt: this.world.now(),
      ...commit,
    });
    if (!record.pr.headIsFork) repo.branches.set(record.pr.headBranch, head);
    record.pr = { ...record.pr, headSha: head, updatedAt: this.world.now() };
    return head;
  }

  /**
   * Changes pull request fields as a human would on the forge. A body or title
   * change records `editor` as the last editor, and a label added here is
   * recorded as applied by `editor` (the author when none is given).
   */
  editPr(
    pr: PrRef,
    patch: Partial<
      Pick<
        PullRequest,
        | "title"
        | "body"
        | "state"
        | "draft"
        | "labels"
        | "baseBranch"
        | "requestedReviewers"
        | "autoMerge"
        | "mergeCommit"
      >
    >,
    editor?: string | Actor,
  ): void {
    const record = this.world.pr(pr);
    const actor = editor === undefined ? record.pr.author : asActor(editor);
    if (patch.body !== undefined) {
      record.bodies.unshift({ body: patch.body, editor: actor, editedAt: this.world.now() });
    }
    if (patch.title !== undefined) record.titleEditor = actor;
    const at = this.world.now();
    for (const label of patch.labels ?? []) {
      if (record.labelAddedAt.has(label)) continue;
      record.labelAddedAt.set(label, at);
      record.labelAddedBy.set(label, editor === undefined ? record.pr.author : asActor(editor));
    }
    for (const label of record.labelAddedBy.keys()) {
      if (patch.labels !== undefined && !patch.labels.includes(label)) {
        record.labelAddedAt.delete(label);
        record.labelAddedBy.delete(label);
      }
    }
    record.pr = { ...record.pr, ...copy(patch), updatedAt: at };
  }

  /**
   * Sets what the forge reports about mergeability. By default it leaves
   * `behindBase` out, as GitHub does; {@link setBehindBase} is the fact itself.
   */
  setMergeability(pr: PrRef, mergeability: Mergeability): void {
    this.world.pr(pr).mergeability = mergeability;
  }

  /** Sets whether the base has commits the head lacks, which only `prs.behindBase` tells. */
  setBehindBase(pr: PrRef, behind: boolean): void {
    this.world.pr(pr).behindBase = behind;
  }

  /** Makes the forge refuse to merge for a policy reason (`not_mergeable`), or lifts the refusal with null. */
  blockMerge(pr: PrRef, reason: string | null): void {
    this.world.pr(pr).mergeBlock = reason;
  }

  /** Makes the forge demand an approval, so `approvals` reports `review_required` until someone approves. */
  requireReview(pr: PrRef, required = true): void {
    this.world.pr(pr).reviewRequired = required;
  }

  /** Sets the changed files, and optionally an exact diff text and size. */
  setFiles(
    pr: PrRef,
    files: readonly ChangedFile[],
    extra: { diff?: string; size?: PrSize } = {},
  ): void {
    const record = this.world.pr(pr);
    record.files = [...files];
    record.diff = extra.diff ?? null;
    record.size = extra.size ?? null;
  }

  /** Puts a file into a commit, for `repo.fileAt`. */
  setFile(repo: RepoRef, commit: Sha, path: string, text: string): void {
    this.world.repo(repo).files.set(`${commit}:${path}`, text);
  }

  /** Every branch the repository has, name and tip. A read for tests and the live-check fake. */
  branches(repo: RepoRef): readonly { readonly name: string; readonly tip: Sha }[] {
    return [...this.world.repo(repo).branches].map(([name, tip]) => ({ name, tip }));
  }

  /**
   * Records a commit the pull request can list, including who made it.
   * Overwrites a commit that was already there.
   */
  noteCommit(
    repo: RepoRef,
    sha: Sha,
    parents: readonly Sha[] = [],
    accountIds: readonly string[] = [],
  ): void {
    this.world.repo(repo).commits.set(sha, {
      parents,
      committedAt: this.world.now(),
      accountIds,
    });
  }

  /** Sets a branch head (or deletes the branch with null) and records the commit. */
  setBranch(repo: RepoRef, branch: string, sha: Sha | null, parents: readonly Sha[] = []): void {
    const record = this.world.repo(repo);
    if (sha === null) {
      record.branches.delete(branch);
      return;
    }
    record.branches.set(branch, sha);
    if (!record.commits.has(sha))
      record.commits.set(sha, { parents, committedAt: this.world.now() });
  }

  /** Seeds answers for the optional `graph` service. Keys are `<base>...<head>` as the caller will pass them. */
  setComparison(
    repo: RepoRef,
    base: string,
    head: string,
    answer: { behindBy?: number; files?: readonly ChangedFile[] },
  ): void {
    const record = this.world.repo(repo);
    if (answer.behindBy !== undefined) record.behind.set(`${base}...${head}`, answer.behindBy);
    if (answer.files !== undefined) record.compare.set(`${base}...${head}`, [...answer.files]);
  }

  /** Seeds a CI run and, optionally, the log of its failed part. */
  addPipeline(repo: RepoRef, run: PipelineRun, failedLog?: string): void {
    const record = this.world.repo(repo);
    record.pipelines.push(run);
    if (failedLog !== undefined) record.pipelineLogs.set(run.id, failedLog);
  }

  /** Counts one more attempt of a run that is over, as when somebody started it again. */
  addAttempt(repo: RepoRef, runId: string): void {
    const { pipelines } = this.world.repo(repo);
    const index = pipelines.findIndex(({ id }) => id === runId);
    const run = pipelines[index];
    if (run === undefined) throw new Error(`no run ${runId}`);
    pipelines[index] = { ...run, status: "completed", attempt: (run.attempt ?? 1) + 1 };
  }

  /** Says which jobs of a run were broken off, as the CI system records it. */
  setBrokenOff(repo: RepoRef, runId: string, jobs: readonly BrokenOffJob[]): void {
    this.world.repo(repo).brokenOffJobs.set(runId, jobs);
  }

  /** Turns the merge queue on for a base branch. */
  enableMergeQueue(repo: RepoRef, baseBranch: string): void {
    this.world.repo(repo).queueBranches.add(baseBranch);
  }

  /** Sets (or clears with null) the state of a pull request's merge queue entry, as the forge would over time. */
  setQueueState(pr: PrRef, state: MergeQueueEntry["state"] | null): void {
    const record = this.world.pr(pr);
    record.queue =
      state === null ? null : { ...(record.queue ?? { pr, headSha: record.pr.headSha }), state };
  }

  /** The queue built `commit` for the pull request, on top of everything ahead of it. */
  setQueueCommit(pr: PrRef, commit: string): void {
    this.world.pr(pr).queueCommit = commit;
    queueLast(this.world, pr);
  }

  /** Whether the list of queue entries comes back cut off. */
  cutQueueList(repo: RepoRef, cut = true): void {
    this.world.repo(repo).queueCut = cut;
  }

  /** Changes fields of the queue entry, as when somebody else queued the pull request again. */
  editQueueEntry(pr: PrRef, change: QueueEntryChange): void {
    const record = this.world.pr(pr);
    if (record.queue === null) throw new Error("the pull request is not in the queue");
    record.queue = withoutUndefined<MergeQueueEntry>({ ...record.queue, ...change });
  }

  /** Sets what `mergeQueue.lastRemoval` answers. */
  setQueueRemoval(pr: PrRef, removal: QueueRemoval | null): void {
    this.world.pr(pr).queueRemoval = removal;
  }

  /** Sets what `identity.rateBudget` reports. */
  setRateBudget(budgets: readonly RateBudget[]): void {
    this.world.budgets = [...budgets];
  }

  // ---- failure injection ----

  /**
   * Makes the next `times` matching calls fail (default: every call until
   * `clearFailures`). `match` is one operation, `"reads"`, `"writes"` or `"*"`.
   * A kind is turned into the error an adapter would throw; an `Error` is thrown as is.
   */
  fail(
    match: FailureMatch,
    failure: HostErrorKind | Error,
    options: { times?: number } = {},
  ): void {
    const make = typeof failure === "string" ? () => hostFailure(failure) : () => failure;
    this.world.inject(match, make, options.times ?? Number.POSITIVE_INFINITY);
  }

  /** Makes matching calls fail with `RateLimited` carrying this reset time. */
  rateLimit(
    match: FailureMatch,
    resetAt: Date,
    options: { times?: number; scope?: "primary" | "secondary" } = {},
  ): void {
    const make = (): Error =>
      new RateLimited("injected rate limit", options.scope ?? "primary", resetAt);
    this.world.inject(match, make, options.times ?? Number.POSITIVE_INFINITY);
  }

  /** Removes every injected failure. */
  clearFailures(): void {
    this.world.clearInjections();
  }

  // ---- inspection (not recorded as calls) ----

  /** Every call made through the `CodeHost` members, in order, including ones that failed by injection. */
  get calls(): readonly FakeCall[] {
    return this.world.calls;
  }

  /** The calls that changed (or tried to change) forge state. */
  writes(): FakeCall[] {
    return this.world.calls.filter((call) => WRITE_OPS.has(call.op));
  }

  /** The calls to one operation. */
  callsTo(op: FakeOp): FakeCall[] {
    return this.world.calls.filter((call) => call.op === op);
  }

  /** Forgets recorded calls, typically after arranging state through the `CodeHost` members. */
  clearCalls(): void {
    this.world.calls.length = 0;
  }

  /** An optional service the test expects to be present. Throws when the fake was built without it. */
  need<K extends OptionalService>(name: K): NonNullable<CodeHost[K]> {
    const service: CodeHost[K] = this[name];
    if (service === undefined) throw new Error(`the fake was built without ${name}`);
    return service;
  }

  /** The pull request as it is now, without recording a call. */
  peekPr(pr: PrRef): PullRequest {
    return this.world.prView(this.world.pr(pr));
  }

  /** The issues of a repository as they are now, without recording a call. */
  peekIssues(repo: RepoRef): Issue[] {
    return [...this.world.repo(repo).issues.values()].map(({ issue }) => copy(issue));
  }

  /** The comments on a target as they are now, without recording a call. */
  peekComments(target: Target): Comment[] {
    return copy(this.world.commentsOf(target));
  }

  /** The review threads as they are now, without recording a call. */
  peekThreads(pr: PrRef): ReviewThread[] {
    return copy(this.world.pr(pr).threads);
  }

  /** A webhook request this fake's `webhooks` member accepts for the event (or rejects, with `authentic: false`). */
  webhookRequest(
    event: NormalisedEvent | null,
    options: { authentic?: boolean } = {},
  ): { rawBody: Uint8Array; headers: WebhookHeaders } {
    const secret = options.authentic === false ? "wrong" : this.world.config.webhookSecret;
    return {
      rawBody: new TextEncoder().encode(JSON.stringify(event)),
      headers: { [FAKE_WEBHOOK_HEADER]: secret },
    };
  }

  private ensureRepo(slug: string, defaultBranch?: string): RepoRecord {
    const existing = this.world.repos.get(slug);
    if (existing !== undefined) {
      if (defaultBranch !== undefined) existing.defaultBranch = defaultBranch;
      return existing;
    }
    const branch = defaultBranch ?? "main";
    const record = newRepoRecord(slug, branch, this.world.nextSha());
    this.world.repos.set(slug, record);
    return record;
  }
}

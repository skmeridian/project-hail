import { HostError, maybeSameAccount } from "../../../src/forge/types.js";
import type { ApprovalRecord, ApprovalSummary, BranchSync } from "../../../src/forge/types.js";
import type {
  MergeQueue,
  PrRef,
  PullCommit,
  PullRequest,
  PullRequests,
} from "../../../src/forge/types.js";
import type { ReviewThread, ReviewThreads, Reviews, Sha } from "../../../src/forge/types.js";
import { copy, newPrRecord, settled } from "./world.js";
import type { PrRecord, RepoRecord, World } from "./world.js";

const DRAFT_PREFIX = "Draft: ";

function requireHead(record: PrRecord, expected: Sha): void {
  if (record.pr.headSha !== expected) {
    throw new HostError(
      "head_moved",
      `expected head ${expected} but the pull request is at ${record.pr.headSha}`,
      409,
    );
  }
}

function countLines(record: PrRecord, sign: "+" | "-"): number | null {
  let total = 0;
  for (const file of record.files) {
    if (file.patch === undefined) return null;
    for (const line of file.patch.split(/\r?\n/u)) {
      if (line.startsWith(sign) && !line.startsWith(sign.repeat(3))) total += 1;
    }
  }
  return total;
}

/** The commits from the base branch to the head, oldest first. A commit nobody seeded has no parents. */
function commitsOf(record: PrRecord, repo: RepoRecord): PullCommit[] {
  const base = repo.branches.get(record.pr.baseBranch);
  const found: PullCommit[] = [];
  const next = [record.pr.headSha];
  for (let sha = next.shift(); sha !== undefined; sha = next.shift()) {
    if (sha === base || found.some((commit) => commit.sha === sha)) continue;
    const { parents = [], accountIds = [] } = repo.commits.get(sha) ?? {};
    found.push({ sha, message: `Change ${sha.slice(0, 7)}`, parents, accountIds, emails: [] });
    next.push(...parents);
  }
  return found.reverse();
}

/** Pull request reads and writes over the fake world. Merge enforces the expected head, as the contract demands. */
export function fakePullRequests(world: World): PullRequests {
  return settled<PullRequests>({
    get: (ref) => {
      world.enter("prs.get", ref);
      return Promise.resolve(world.prView(world.pr(ref)));
    },
    list: (repo, filter) => {
      world.enter("prs.list", repo, filter);
      const state = filter?.state ?? "open";
      const matches = [...world.repo(repo).prs.values()]
        .filter(({ pr }) => state === "all" || pr.state === state)
        .filter(({ pr }) => filter?.headBranch === undefined || pr.headBranch === filter.headBranch)
        .filter(({ pr }) => filter?.baseBranch === undefined || pr.baseBranch === filter.baseBranch)
        .filter(({ pr }) => filter?.label === undefined || pr.labels.includes(filter.label))
        .filter(
          ({ pr }) =>
            filter?.updatedSince === undefined ||
            Date.parse(pr.updatedAt) >= Date.parse(filter.updatedSince),
        );
      return Promise.resolve(matches.map((record) => world.prView(record)));
    },
    mergeability: (ref) => {
      world.enter("prs.mergeability", ref);
      const record = world.pr(ref);
      return Promise.resolve(
        copy({
          draft: record.pr.draft,
          ...(world.config.capabilities.mergeQueue ? { inMergeQueue: record.queue !== null } : {}),
          ...record.mergeability,
        }),
      );
    },
    mergedWith: (repo, commit, baseBranch) => {
      world.enter("prs.mergedWith", repo, commit);
      const found = [...world.repo(repo).prs.values()].filter(
        ({ pr }) => pr.mergeCommit === commit && pr.baseBranch === baseBranch,
      );
      return Promise.resolve(found.length === 1 ? (found[0]?.pr.ref.number ?? null) : null);
    },
    behindBase: (pull) => {
      world.enter("prs.behindBase", pull);
      return Promise.resolve(world.pr(pull.ref).behindBase);
    },
    // A merge commit of no letters: the branch does not show it yet.
    mergedInto: (ref, branch) => {
      world.enter("prs.mergedInto", ref, branch);
      const { mergeCommit, baseBranch } = world.pr(ref).pr;
      return Promise.resolve((mergeCommit ?? "") !== "" && baseBranch === branch);
    },
    closes: (ref) => {
      world.enter("prs.closes", ref);
      const body = world.pr(ref).pr.body;
      const found = new Set<number>();
      const words = /\b(?:close[sd]?|fix(?:es|ed)?|resolv(?:e|es|ed))\s+#?(\d+)\b/giu;
      for (const match of body.matchAll(words)) {
        const value = Number(match[1]);
        if (Number.isSafeInteger(value) && value > 0) found.add(value);
      }
      return Promise.resolve(
        [...found]
          .sort((a, b) => a - b)
          .map((number) => ({
            repo: ref.repo.slug,
            number,
          })),
      );
    },
    size: (ref) => {
      world.enter("prs.size", ref);
      const record = world.pr(ref);
      return Promise.resolve(
        record.size ?? {
          changedFiles: record.files.length,
          additions: countLines(record, "+"),
          deletions: countLines(record, "-"),
        },
      );
    },
    files: (ref) => {
      world.enter("prs.files", ref);
      return Promise.resolve(copy(world.pr(ref).files));
    },
    commits: ({ ref }) => {
      world.enter("prs.commits", ref);
      return Promise.resolve(commitsOf(world.pr(ref), world.repo(ref.repo)));
    },
    diff: (ref) => {
      world.enter("prs.diff", ref);
      const record = world.pr(ref);
      if (record.diff !== null) return Promise.resolve(record.diff);
      const parts = record.files.map(
        (file) =>
          `diff --git a/${file.previousPath ?? file.path} b/${file.path}\n${file.patch ?? ""}\n`,
      );
      return Promise.resolve(parts.join(""));
    },
    create: (repo, input) => {
      world.enter("prs.create", repo, input);
      const record = world.repo(repo);
      const headSha = record.branches.get(input.head);
      if (headSha === undefined || !record.branches.has(input.base)) {
        throw new HostError("validation", "head or base branch does not exist", 422);
      }
      const open = [...record.prs.values()].some(
        (entry) =>
          entry.pr.state === "open" &&
          !entry.pr.headIsFork &&
          entry.pr.headBranch === input.head &&
          entry.pr.baseBranch === input.base,
      );
      if (open)
        throw new HostError("validation", "a pull request already exists for this head", 422);
      const number = record.nextNumber;
      record.nextNumber += 1;
      const native = world.config.capabilities.drafts === "native";
      const prefixed = world.config.capabilities.drafts === "title-prefix";
      const draft = input.draft === true && (native || prefixed);
      const pr: PullRequest = {
        ref: { repo, number },
        hostId: world.nextId("pr"),
        state: "open",
        draft,
        title: draft && prefixed ? `${DRAFT_PREFIX}${input.title}` : input.title,
        body: input.body,
        author: world.config.bot,
        headBranch: input.head,
        headSha,
        headIsFork: false,
        baseBranch: input.base,
        labels: [],
        requestedReviewers: [],
        updatedAt: world.now(),
        url: `${world.config.instance}/${repo.slug}/pulls/${String(number)}`,
      };
      record.prs.set(number, newPrRecord(pr, pr.updatedAt));
      return Promise.resolve(world.prView(world.pr(pr.ref)));
    },
    update: (ref, patch) => {
      world.enter("prs.update", ref, patch);
      const record = world.pr(ref);
      if (patch.baseBranch !== undefined && !world.repo(ref.repo).branches.has(patch.baseBranch)) {
        throw new HostError("validation", `no branch ${patch.baseBranch}`, 422);
      }
      if (patch.title !== undefined) record.titleEditor = world.config.bot;
      if (patch.body !== undefined) {
        record.bodies.unshift({ body: patch.body, editor: world.config.bot });
      }
      record.pr = {
        ...record.pr,
        title: patch.title ?? record.pr.title,
        body: patch.body ?? record.pr.body,
        baseBranch: patch.baseBranch ?? record.pr.baseBranch,
        updatedAt: world.now(),
      };
      return Promise.resolve();
    },
    setDraft: (ref, draft) => {
      world.enter("prs.setDraft", ref, draft);
      const mode = world.config.capabilities.drafts;
      if (mode === "none") throw new HostError("unsupported", "this forge has no drafts");
      const record = world.pr(ref);
      let title = record.pr.title;
      if (mode === "title-prefix") {
        const bare = title.startsWith(DRAFT_PREFIX) ? title.slice(DRAFT_PREFIX.length) : title;
        title = draft ? `${DRAFT_PREFIX}${bare}` : bare;
      }
      record.pr = { ...record.pr, draft, title, updatedAt: world.now() };
      return Promise.resolve();
    },
    merge: (ref, options) => {
      world.enter("prs.merge", ref, options);
      const record = world.pr(ref);
      if (record.pr.state !== "open") {
        throw new HostError("not_mergeable", `pull request is ${record.pr.state}`, 405);
      }
      requireHead(record, options.expectedHead);
      if (record.pr.draft) throw new HostError("not_mergeable", "pull request is a draft", 405);
      if (record.mergeBlock !== null) throw new HostError("not_mergeable", record.mergeBlock, 405);
      if (record.mergeability.conflicts === "conflicting") {
        throw new HostError("conflict", "pull request has conflicts", 405);
      }
      const repo = world.repo(ref.repo);
      const mergeCommit = world.nextSha();
      const at = world.now();
      repo.branches.set(record.pr.baseBranch, mergeCommit);
      if (options.deleteBranch === true) repo.branches.delete(record.pr.headBranch);
      record.pr = { ...record.pr, state: "merged", mergedAt: at, mergeCommit, updatedAt: at };
      record.queue = null;
      return Promise.resolve({ mergeCommit });
    },
  });
}

/** Derives the approval summary from the reviews: each author's latest approving or blocking review counts. */
export function summariseApprovals(world: World, record: PrRecord): ApprovalSummary {
  const mode = world.config.capabilities.approvals;
  if (mode === "none") return { state: "none", approvers: [] };
  const latest = new Map<string, ApprovalRecord | null>();
  for (const review of record.reviews) {
    if (review.state === "dismissed") latest.set(review.author.login, null);
    if (review.state !== "approved" && review.state !== "changes_requested") continue;
    latest.set(review.author.login, {
      approver: review.author,
      ...(world.config.mayApprove.includes(review.author.id ?? "") ? { canApprove: true } : {}),
      state: review.state,
      at: review.submittedAt,
      ...(mode === "commit-bound" && review.commit !== undefined ? { commit: review.commit } : {}),
    });
  }
  const approvers = [...latest.values()].filter((entry) => entry !== null);
  const state = approvers.some((entry) => entry.state === "changes_requested")
    ? "changes_requested"
    : approvers.some((entry) => entry.state === "approved")
      ? "approved"
      : record.reviewRequired
        ? "review_required"
        : "none";
  return { state, approvers };
}

/** Reviews and approvals. `requestReview` exists only when the capability says so, `texts` unless a test opts out. */
export function fakeReviews(world: World, withTexts = true): Reviews {
  const texts: Pick<Reviews, "texts"> = {
    texts: (ref) => {
      world.enter("reviews.texts", ref);
      const { reviews: all, reviewEdits } = world.pr(ref);
      return Promise.resolve(
        copy(
          all.map(({ id, author, body }) => ({
            ...{ reviewId: id, author, body, edited: false },
            ...reviewEdits.get(id),
          })),
        ),
      );
    },
  };
  const reviews: Reviews = {
    ...(withTexts ? texts : {}),
    list: (ref) => {
      world.enter("reviews.list", ref);
      return Promise.resolve(copy(world.pr(ref).reviews));
    },
    dismissals: (ref) => {
      world.enter("reviews.dismissals", ref);
      return Promise.resolve(copy(world.pr(ref).dismissals));
    },
    approve: (ref, body, options) => {
      world.enter("reviews.approve", ref, body, options);
      const record = world.pr(ref);
      requireHead(record, options.expectedHead);
      if (maybeSameAccount(record.pr.author, world.config.bot)) {
        throw new HostError("validation", "the account cannot approve its own pull request", 422);
      }
      record.reviews.push({
        id: world.nextId("review"),
        author: world.config.bot,
        state: "approved",
        body,
        commit: record.pr.headSha,
        submittedAt: world.now(),
      });
      return Promise.resolve();
    },
    approvals: (ref) => {
      world.enter("reviews.approvals", ref);
      return Promise.resolve(copy(summariseApprovals(world, world.pr(ref))));
    },
  };
  if (!world.config.capabilities.reviewerRequest) return settled(reviews);
  return settled<Reviews>({
    ...reviews,
    requestReview: (ref: PrRef, logins: readonly string[], options) => {
      world.enter("reviews.requestReview", ref, logins, options);
      const record = world.pr(ref);
      const known = new Set(record.pr.requestedReviewers.map((actor) => actor.login));
      const added = logins.filter((login) => !known.has(login)).map((login) => ({ login }));
      record.pr = {
        ...record.pr,
        requestedReviewers: [...record.pr.requestedReviewers, ...added],
        updatedAt: world.now(),
      };
      return Promise.resolve();
    },
  });
}

/** Review threads. `setResolved` exists only when the forge can resolve threads. */
export function fakeReviewThreads(world: World): ReviewThreads {
  const find = (ref: PrRef, threadId: string): { record: PrRecord; index: number } => {
    const record = world.pr(ref);
    const index = record.threads.findIndex((thread) => thread.id === threadId);
    if (index < 0) throw new HostError("not_found", `no review thread ${threadId}`, 404);
    return { record, index };
  };
  const threads: ReviewThreads = {
    list: (ref) => {
      world.enter("threads.list", ref);
      return Promise.resolve(copy(world.pr(ref).threads));
    },
    reply: (ref, threadId, body) => {
      world.enter("threads.reply", ref, threadId, body);
      const { record, index } = find(ref, threadId);
      const thread = record.threads[index];
      if (thread === undefined) return Promise.resolve();
      record.threads[index] = {
        ...thread,
        replies: [
          ...thread.replies,
          {
            ...{ id: world.nextId("reply"), createdAt: world.now(), author: world.config.bot },
            ...{ body, published: true, edited: false },
          },
        ],
      };
      return Promise.resolve();
    },
  };
  if (!world.config.capabilities.threadResolve) return settled(threads);
  return settled<ReviewThreads>({
    ...threads,
    setResolved: (ref: PrRef, threadId: string, resolved: boolean) => {
      world.enter("threads.setResolved", ref, threadId, resolved);
      const { record, index } = find(ref, threadId);
      const thread = record.threads[index];
      if (thread !== undefined) {
        const next: { -readonly [K in keyof ReviewThread]: ReviewThread[K] } = {
          ...thread,
          resolved,
        };
        if (resolved) next.resolvedBy = world.config.bot;
        else delete next.resolvedBy;
        record.threads[index] = next;
      }
      return Promise.resolve();
    },
  });
}

/** Server-side branch update: a merge of the base into the head, guarded by the expected head. */
export function fakeBranchSync(world: World): BranchSync {
  return settled<BranchSync>({
    updateFromBase: (ref, expectedHead) => {
      world.enter("branchSync.updateFromBase", ref, expectedHead);
      const record = world.pr(ref);
      requireHead(record, expectedHead);
      if (record.mergeability.conflicts === "conflicting") {
        throw new HostError("conflict", "the base does not merge cleanly into the head", 409);
      }
      const repo = world.repo(ref.repo);
      const baseSha = repo.branches.get(record.pr.baseBranch);
      const head = world.nextSha();
      const at = world.now();
      repo.commits.set(head, {
        parents: baseSha === undefined ? [expectedHead] : [expectedHead, baseSha],
        committedAt: at,
      });
      repo.branches.set(record.pr.headBranch, head);
      record.pr = { ...record.pr, headSha: head, updatedAt: at };
      record.behindBase = false;
      const { behindBase, ...rest } = record.mergeability;
      if (behindBase !== undefined) record.mergeability = rest;
      return Promise.resolve();
    },
  });
}

/** Puts a queued pull request at the end of the queue, unless it has a place already. */
export function queueLast(world: World, { repo, number }: PrRef): void {
  const { queueOrder } = world.repo(repo);
  if (!queueOrder.includes(number)) queueOrder.push(number);
}

/** A merge queue: entries are kept per pull request and enqueue is guarded by the expected head. */
export function fakeMergeQueue(world: World): MergeQueue {
  let entries = 0;
  return settled<MergeQueue>({
    builtOn: (repo, batch) => {
      world.enter("mergeQueue.builtOn", repo, batch);
      const found = world.repo(repo).commits.get(batch);
      if (found === undefined) throw new HostError("not_found", `no commit ${batch}`, 404);
      return Promise.resolve(found.parents[0] ?? null);
    },
    enabledFor: (repo, baseBranch) => {
      world.enter("mergeQueue.enabledFor", repo, baseBranch);
      return Promise.resolve(world.repo(repo).queueBranches.has(baseBranch));
    },
    entry: (ref) => {
      world.enter("mergeQueue.entry", ref);
      return Promise.resolve(copy(world.pr(ref).queue));
    },
    enqueue: (ref, expectedHead) => {
      world.enter("mergeQueue.enqueue", ref, expectedHead);
      const record = world.pr(ref);
      requireHead(record, expectedHead);
      if (!world.repo(ref.repo).queueBranches.has(record.pr.baseBranch)) {
        throw new HostError("unsupported", "no merge queue on the base branch");
      }
      record.queue ??= {
        pr: ref,
        headSha: expectedHead,
        state: "queued",
        enqueuedAt: world.now(),
        id: `entry-${String((entries += 1))}`,
        enqueuedBy: world.config.bot,
      };
      queueLast(world, ref);
      return Promise.resolve();
    },
    dequeue: (ref) => {
      world.enter("mergeQueue.dequeue", ref);
      world.pr(ref).queue = null;
      return Promise.resolve();
    },
    line: (ref) => {
      world.enter("mergeQueue.line", ref);
      const { queue, queueCommit, pr } = world.pr(ref);
      if (queue === null) return Promise.resolve(null);
      const { queueOrder, queueCut } = world.repo(ref.repo);
      const place = queueOrder.indexOf(ref.number);
      const queued = (numbers: readonly number[]) =>
        numbers
          .map((number) => world.pr({ ...ref, number }))
          .filter((other) => other.queue !== null && other.pr.baseBranch === pr.baseBranch)
          .map((other) => ({
            ...{ pr: other.pr.ref, headSha: other.pr.headSha, commit: other.queueCommit },
          }));
      const ahead = queued(queueOrder.slice(0, Math.max(0, place)));
      const behind = place < 0 ? [] : queued(queueOrder.slice(place + 1));
      return Promise.resolve({
        ...{ id: queue.id ?? "", headSha: pr.headSha, commit: queueCommit, ahead, behind },
        complete: !queueCut,
      });
    },
    lastRemoval: (ref) => {
      world.enter("mergeQueue.lastRemoval", ref);
      return Promise.resolve(copy(world.pr(ref).queueRemoval));
    },
  });
}

import type {
  CodeHost,
  Comment,
  Issue,
  PrRef,
  PullRequest,
  PushCredentials,
  RepoRef,
} from "./types.js";

/**
 * The members of a `CodeHost` that are services (objects with methods). The
 * other members are named here, so a new member of `CodeHost` is a service
 * until someone says otherwise and must be classified below.
 */
export type ServiceKey = Exclude<
  keyof CodeHost,
  "kind" | "forgeId" | "instance" | "capabilities" | "writeSpacing"
>;

/** A service of a `CodeHost` with its optional members made visible. */
type ServiceOf<S extends ServiceKey> = Required<NonNullable<CodeHost[S]>>;

/** Whether a method changes the forge (`write`) or only reads from it. */
export type ForgeAccess = "read" | "write";

/**
 * The shape {@link FORGE_METHOD_ACCESS} must have: one entry per method of
 * every service, no more and no fewer. A method that answers `Promise<void>`
 * can only be a write (a read that answers nothing does not exist), so the
 * type refuses to let one be marked `read`.
 */
type AccessShape = {
  readonly [S in ServiceKey]: {
    readonly [M in keyof ServiceOf<S>]: ServiceOf<S>[M] extends (...args: never[]) => Promise<void>
      ? "write"
      : ForgeAccess;
  };
};

/**
 * Every method of every `CodeHost` service, marked `read` or `write`. This is
 * the list the write guard works from, and it is exhaustive by construction:
 * adding a method (or a service) to the forge contract without adding it here
 * does not compile, so a new write cannot bypass shadow mode by being
 * forgotten.
 *
 * `identity.pushCredentials` is a write although it changes nothing by
 * itself: what it returns is the capability to push, so it is withheld
 * outside `live` like any other write. `identity.gitCredentials` is the
 * read-side credential; on a forge that issues one kind of token it could
 * push too, which is why `git push` itself goes through `sendWhenLive` and
 * accepts only a credential marked for pushing.
 */
export const FORGE_METHOD_ACCESS = {
  prs: {
    get: "read",
    mergedInto: "read",
    list: "read",
    mergeability: "read",
    lastPusher: "read",
    unsignedCommits: "read",
    commits: "read",
    branchChanges: "read",
    behindBase: "read",
    closes: "read",
    size: "read",
    files: "read",
    diff: "read",
    mergedWith: "read",
    create: "write",
    update: "write",
    setDraft: "write",
    merge: "write",
  },
  comments: { post: "write", list: "read", get: "read" },
  reviews: {
    list: "read",
    texts: "read",
    dismissals: "read",
    approve: "write",
    approvals: "read",
    requestReview: "write",
  },
  threads: { list: "read", reply: "write", setResolved: "write" },
  checks: {
    atCommit: "read",
    requiredFor: "read",
    annotations: "read",
    ownSource: "read",
    publishOwn: "write",
  },
  repo: {
    stableId: "read",
    isPublic: "read",
    defaultBranch: "read",
    branchHead: "read",
    fileAt: "read",
    deleteBranch: "write",
    cloneUrl: "read",
    prHeadRefspec: "read",
    webUrl: "read",
  },
  identity: {
    whoami: "read",
    account: "read",
    isSelf: "read",
    isBotAccount: "read",
    gitCredentials: "read",
    pushCredentials: "write",
    rateBudget: "read",
  },
  webhooks: { verify: "read", parse: "read", recentDeliveries: "read" },
  labels: { list: "read", add: "write", remove: "write", ensure: "write", find: "read" },
  issues: { get: "read", list: "read", create: "write", update: "write" },
  branchSync: { updateFromBase: "write" },
  graph: { behindBy: "read", isAncestor: "read", commit: "read", changedFiles: "read" },
  ci: { list: "read", failedLog: "read", brokenOff: "read" },
  ciReruns: { rerun: "write" },
  mergeQueue: {
    enabledFor: "read",
    entry: "read",
    enqueue: "write",
    dequeue: "write",
    lastRemoval: "read",
    line: "read",
    builtOn: "read",
  },
  editHistory: {
    lastEditors: "read",
    bodyHistory: "read",
    labelAddedAt: "read",
    labelAppliedBy: "read",
    reviewRequestedBy: "read",
  },
  permissionLookup: { permissionOf: "read", isTeamMember: "read" },
  issueSource: { listOpen: "read", read: "read" },
  issueParts: { create: "write", findByMarker: "read", link: "write", close: "write" },
} as const satisfies AccessShape;

type AccessTable = typeof FORGE_METHOD_ACCESS;

/** The names of the write methods of one service, read off {@link FORGE_METHOD_ACCESS}. */
export type WriteMethod<S extends ServiceKey> = {
  [M in keyof AccessTable[S]]: AccessTable[S][M] extends "write" ? M : never;
}[keyof AccessTable[S]];

/** A value in the logged summary of a write. Strings are redacted and cut before they are logged. */
export type WouldValue = string | number | boolean | readonly string[] | undefined;

/** What the guard needs to synthesise a result without calling the forge. */
export interface ShadowContext {
  /** A fresh id that no forge issues; starts with the guard's shadow prefix. */
  id(): string;
  /** The current time as an ISO string. */
  now(): string;
}

/**
 * How one write is described and answered when it is not sent: the repository
 * the mode is decided for, a human-readable target, the fields worth logging
 * and, for a write that returns something, the stand-in result.
 */
export type WouldWrite<R> = {
  readonly repo: RepoRef;
  readonly target: string;
  readonly detail: Readonly<Record<string, WouldValue>>;
} & ([R] extends [void] ? unknown : { readonly shadow: (context: ShadowContext) => R });

type SpecOf<F> = F extends (...args: infer A) => Promise<infer R>
  ? (...args: A) => WouldWrite<R>
  : never;

type WriteSpecs = {
  readonly [S in ServiceKey]: {
    readonly [M in WriteMethod<S>]: M extends keyof ServiceOf<S> ? SpecOf<ServiceOf<S>[M]> : never;
  };
};

const prTarget = (pr: PrRef): string => `${pr.repo.slug}#${String(pr.number)}`;

/** The login on every synthetic result. Not a valid account name on any supported forge. */
export const SHADOW_ACTOR = { login: "hail:shadow" } as const;

/**
 * One description per write method. The mapped type makes this exhaustive
 * too: a method marked `write` above without an entry here does not compile.
 * Bodies and titles are passed on as they are; the guard redacts and cuts
 * every string before it reaches a log.
 */
export const WRITE_SPECS: WriteSpecs = {
  prs: {
    create: (repo, input) => ({
      repo,
      target: repo.slug,
      detail: { ...input },
      shadow: (context): PullRequest => ({
        ref: { repo, number: 0 },
        hostId: context.id(),
        state: "open",
        draft: input.draft ?? false,
        title: input.title,
        body: input.body,
        author: SHADOW_ACTOR,
        headBranch: input.head,
        headSha: "0".repeat(40),
        headIsFork: false,
        baseBranch: input.base,
        labels: [],
        requestedReviewers: [],
        updatedAt: context.now(),
        url: "",
      }),
    }),
    update: (pr, patch) => ({ repo: pr.repo, target: prTarget(pr), detail: { ...patch } }),
    setDraft: (pr, draft) => ({ repo: pr.repo, target: prTarget(pr), detail: { draft } }),
    merge: (pr, options) => ({
      repo: pr.repo,
      target: prTarget(pr),
      detail: { ...options },
      shadow: () => ({}),
    }),
  },
  comments: {
    post: (target, body, options) => ({
      repo: target.repo,
      target: prTarget(target),
      detail: { body, as: options?.as },
      shadow: (context): Comment => ({
        id: context.id(),
        author: SHADOW_ACTOR,
        body,
        createdAt: context.now(),
      }),
    }),
  },
  reviews: {
    approve: (pr, body, options) => ({
      repo: pr.repo,
      target: prTarget(pr),
      detail: { body, expectedHead: options.expectedHead },
    }),
    requestReview: (pr, logins, options) => ({
      repo: pr.repo,
      target: prTarget(pr),
      detail: { logins, as: options?.as },
    }),
  },
  threads: {
    reply: (pr, threadId, body) => ({
      repo: pr.repo,
      target: prTarget(pr),
      detail: { threadId, body },
    }),
    setResolved: (pr, threadId, resolved) => ({
      repo: pr.repo,
      target: prTarget(pr),
      detail: { threadId, resolved },
    }),
  },
  checks: {
    publishOwn: (repo, check) => ({
      repo,
      target: repo.slug,
      detail: { name: check.name, sha: check.sha, state: check.state },
    }),
  },
  repo: {
    deleteBranch: (repo, branch, expectedHead) => ({
      repo,
      target: repo.slug,
      detail: { branch, expectedHead },
    }),
  },
  identity: {
    // The stand-in's password is a shadow id: it opens nothing, and a push refuses it.
    pushCredentials: (repo, as) => ({
      repo,
      target: repo.slug,
      detail: { as },
      shadow: (context): PushCredentials => ({
        username: SHADOW_ACTOR.login,
        password: context.id(),
        use: "push",
      }),
    }),
  },
  webhooks: {},
  labels: {
    add: (target, labels) => ({ repo: target.repo, target: prTarget(target), detail: { labels } }),
    remove: (target, labels) => ({
      repo: target.repo,
      target: prTarget(target),
      detail: { labels },
    }),
    // "exists" is the answer that asks nothing more of the caller.
    ensure: (repo, label) => ({
      repo,
      target: repo.slug,
      detail: { name: label.name },
      shadow: () => "exists",
    }),
  },
  issues: {
    create: (repo, input) => ({
      repo,
      target: repo.slug,
      detail: { title: input.title, body: input.body, labels: input.labels },
      shadow: (context): Issue => ({
        ref: { repo, number: 0 },
        state: "open",
        title: input.title,
        body: input.body,
        author: SHADOW_ACTOR,
        labels: [...(input.labels ?? [])],
        createdAt: context.now(),
      }),
    }),
    update: (issue, patch) => ({ repo: issue.repo, target: prTarget(issue), detail: { ...patch } }),
  },
  branchSync: {
    updateFromBase: (pr, expectedHead) => ({
      repo: pr.repo,
      target: prTarget(pr),
      detail: { expectedHead },
    }),
  },
  graph: {},
  ci: {},
  ciReruns: {
    rerun: (repo, runId, options) => ({
      repo,
      target: repo.slug,
      detail: { runId, failedOnly: options?.failedOnly },
    }),
  },
  mergeQueue: {
    enqueue: (pr, expectedHead) => ({
      repo: pr.repo,
      target: prTarget(pr),
      detail: { expectedHead },
    }),
    dequeue: (pr) => ({ repo: pr.repo, target: prTarget(pr), detail: {} }),
  },
  editHistory: {},
  permissionLookup: {},
  issueSource: {},
  issueParts: {
    create: (repo, draft) => ({
      repo,
      target: repo.slug,
      detail: { title: draft.title, marker: draft.marker },
      shadow: (): {
        number: number;
        duplicate: boolean;
        otherNumber: number | null;
        reason: string | null;
      } => ({
        number: 0,
        duplicate: false,
        otherNumber: null,
        reason: null,
      }),
    }),
    link: (repo, parent, child) => ({
      repo,
      target: `${repo.slug}#${String(parent)}`,
      detail: { parent, child },
      shadow: (): { outcome: "linked" } => ({ outcome: "linked" }),
    }),
    close: (repo, number) => ({
      repo,
      target: `${repo.slug}#${String(number)}`,
      detail: { number },
    }),
  },
};

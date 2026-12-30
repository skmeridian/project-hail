import type { Clock } from "../../core/types.js";
import type {
  BranchSync,
  Checks,
  CiPipelines,
  CiReruns,
  CodeHost,
  EditHistory,
  ForgeCapabilities,
} from "../types.js";
import type { HttpTransport, Identity, Labels, MergeQueue } from "../types.js";
import type {
  IssueParts,
  IssueSource,
  PermissionLookup,
  PullRequests,
  RepoMeta,
} from "../types.js";
import type { RecentDeliveries, RecentDelivery } from "../types/webhook.js";
import type { ReviewThreads, TokenProvider, WebhookSource } from "../types.js";
import { GitHubApi } from "./api.js";
import { createBranchChanges } from "./branchChanges.js";
import { createBranchSync } from "./branchSync.js";
import { createChecks } from "./checks.js";
import type { GitHubChecks } from "./checks.js";
import { createCi } from "./ci.js";
import { createCiReruns } from "./ciReruns.js";
import { createCommentReads, createCommentWrites } from "./comments.js";
import type { CommentReads, CommentWrites } from "./comments.js";
import { createEditHistory } from "./editHistory.js";
import { createIdentity } from "./identity.js";
import { createGitHubIssueParts } from "./issueParts.js";
import { createGitHubIssueSource } from "./issueSource.js";
import { createLabelReads, createLabelWrites } from "./labels.js";
import { createLastPusher } from "./lastPusher.js";
import { createMergeQueue } from "./mergeQueue.js";
import { createOwnChecks } from "./ownChecks.js";
import { createWritePacer } from "./pacing.js";
import type { WritePacer } from "./pacing.js";
import { createPermissionLookup } from "./permissions.js";
import { createPullRequestWrites } from "./pullWrites.js";
import type { GitHubPullRequestWrites } from "./pullWrites.js";
import { createPullRequestReads } from "./pulls.js";
import type { GitHubPullRequestReads } from "./pulls.js";
import type { MayWriteContents } from "./requiredChecks.js";
import { DEFAULT_WEB_URL, createDeleteBranch, createRepoReads } from "./repo.js";
import { createReviewReads, createReviewWrites } from "./reviews.js";
import type { GitHubReviewReads, GitHubReviewWrites } from "./reviews.js";
import { createBehindBase } from "./behindBase.js";
import { createReviewThreads } from "./threads.js";
import { createGitHubWebhookSource } from "./webhook.js";
import { createPullCommits, createUnsignedCommits } from "./unsignedCommits.js";
import { reqRecord } from "./json.js";

function recentDelivery(value: unknown): RecentDelivery {
  const row = reqRecord(value, "", "GitHub delivery");
  const text = (name: string): string => {
    const item = row[name];
    if (typeof item !== "string") throw new TypeError("invalid GitHub delivery");
    return item;
  };
  const number = (name: string): number => {
    const item = row[name];
    if (typeof item !== "number" || !Number.isFinite(item)) {
      throw new TypeError("invalid GitHub delivery");
    }
    return item;
  };
  if (typeof row["redelivery"] !== "boolean") throw new TypeError("invalid GitHub delivery");
  const action = row["action"];
  if (action !== undefined && action !== null && typeof action !== "string") {
    throw new TypeError("invalid GitHub delivery");
  }
  return {
    id: String(row["id"]),
    guid: text("guid"),
    deliveredAt: text("delivered_at"),
    redelivery: row["redelivery"],
    duration: number("duration"),
    status: text("status"),
    statusCode: number("status_code"),
    event: text("event"),
    action: action ?? null,
  };
}

/** Configuration of one GitHub instance. */
export interface GitHubCodeHostOptions {
  /** The configuration key of this instance. */
  readonly forgeId: string;
  /** The installation's default forge; decides whether keys carry a forge suffix. */
  readonly defaultForgeId: string;
  readonly transport: HttpTransport;
  /** App JWT transport for App-wide read endpoints. */
  readonly appTransport?: HttpTransport;
  /**
   * A transport bound to read-only credentials (for a GitHub App, the
   * `read` use of its token provider). Every GET and GraphQL query then
   * travels with a token that cannot write. Defaults to `transport`.
   */
  readonly readTransport?: HttpTransport;
  /**
   * A transport for comments and labels, whose token can neither push nor
   * merge (the `post` use of the token provider). Defaults to `transport`.
   */
  readonly postTransport?: HttpTransport;
  /**
   * A transport that may start a workflow run again (the `ci-rerun` use of
   * the token provider), and is used for nothing else. Absent, the default:
   * the host has no `ciReruns`, and nothing is ever re-run.
   */
  readonly ciRerunTransport?: HttpTransport;
  /** Credentials for host-side `git`. API calls get theirs from the transport. */
  readonly tokens: TokenProvider;
  /**
   * For a GitHub App: whether its installation grants to write contents. The
   * default asks GitHub with the writing credential, which fits a personal token.
   */
  readonly mayWriteContents?: MayWriteContents;
  /** For fetching only; must really be read-only. See `GitHubIdentityOptions.fetchTokens`. */
  readonly fetchTokens?: TokenProvider;
  /** For pushing only. Defaults to `tokens`. */
  readonly pushTokens?: TokenProvider;
  /**
   * For publishing Hail's own check: a transport whose token may write checks
   * and the App's id. Absent (no App): the host cannot publish one.
   */
  readonly ownChecks?: {
    readonly transport: HttpTransport;
    readonly appId: () => Promise<number>;
  };
  /** Webhook secrets; at least one. */
  readonly webhookSecrets: readonly string[];
  /** Web base URL. Default public GitHub. */
  readonly webUrl?: string;
  /** REST base URL. Default public GitHub; a self-hosted instance uses `https://<host>/api/v3`. */
  readonly apiUrl?: string;
  /** GraphQL endpoint. A self-hosted instance uses `https://<host>/api/graphql`. */
  readonly graphqlUrl?: string;
  readonly apiVersion?: string;
  readonly maxPages?: number;
  /** Every login the bot writes as, in any spelling. */
  readonly selfLogins?: readonly string[];
  /**
   * What kind of account the bot is. An App cannot be requested as a
   * reviewer, so `reviewer` consent needs a `user` account. Default `app`.
   */
  readonly botAccount?: "app" | "user";
  /** Time source for write pacing and rate-limit fallbacks. Default: the system clock. */
  readonly clock?: Pick<Clock, "now" | "sleep">;
  /** Replaces the built-in write pacer, for callers that pace in the transport. */
  readonly pacer?: WritePacer;
}

/**
 * The GitHub `CodeHost`, with the adapter's richer return types visible to
 * code that imports it directly. Code written against `CodeHost` sees the
 * shared shapes.
 */
export interface GitHubCodeHost extends CodeHost {
  readonly kind: "github";
  readonly prs: GitHubPullRequestReads &
    GitHubPullRequestWrites &
    Required<
      Pick<
        PullRequests,
        "behindBase" | "branchChanges" | "commits" | "lastPusher" | "unsignedCommits"
      >
    >;
  readonly comments: CommentReads & CommentWrites;
  readonly reviews: GitHubReviewReads &
    Partial<GitHubReviewWrites> &
    Pick<GitHubReviewWrites, "approve">;
  readonly threads: Required<ReviewThreads>;
  readonly checks: GitHubChecks & Pick<Checks, "ownSource" | "publishOwn">;
  readonly repo: RepoMeta;
  readonly identity: Identity;
  readonly webhooks: WebhookSource;
  readonly labels: Labels;
  readonly branchSync: BranchSync;
  readonly mergeQueue: Required<MergeQueue>;
  readonly ci: CiPipelines;
  /** Present only with a `ciRerunTransport`. */
  readonly ciReruns?: CiReruns;
  readonly editHistory: Required<EditHistory>;
  readonly permissionLookup: PermissionLookup;
  readonly issueSource: IssueSource;
  readonly issueParts: IssueParts;
}

/** What GitHub can do. `reviewerRequest` depends on the kind of bot account. */
export function githubCapabilities(botAccount: "app" | "user" = "app"): ForgeCapabilities {
  return {
    labels: true,
    hiddenMarkers: true,
    threadResolve: true,
    drafts: "native",
    mergeHeadGuard: "native",
    mergeQueue: true,
    checks: true,
    requiredChecks: true,
    approvals: "commit-bound",
    webhookAuth: "hmac-sha256",
    editHistory: true,
    reviewerRequest: botAccount === "user",
    branchSync: true,
    issueSource: true,
    issueParts: true,
  };
}

const SYSTEM_CLOCK: Pick<Clock, "now" | "sleep"> = {
  now: () => new Date(),
  sleep: (ms) =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    }),
};

/**
 * Assembles the GitHub `CodeHost` from its services.
 *
 * Every call goes through the given transport; the adapter never starts a
 * process and never hands a credential to anything but the host's own `git`.
 * All writes share one pacer, so comment bursts stay inside GitHub's
 * secondary rate limits.
 */
export function createGitHubCodeHost(options: GitHubCodeHostOptions): GitHubCodeHost {
  const clock = options.clock ?? SYSTEM_CLOCK;
  const apiOver = (transport: HttpTransport): GitHubApi =>
    new GitHubApi({
      transport,
      ...(options.readTransport === undefined ? {} : { readTransport: options.readTransport }),
      now: () => clock.now(),
      ...(options.apiUrl === undefined ? {} : { apiUrl: options.apiUrl }),
      ...(options.graphqlUrl === undefined ? {} : { graphqlUrl: options.graphqlUrl }),
      ...(options.apiVersion === undefined ? {} : { apiVersion: options.apiVersion }),
      ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
    });
  const api = apiOver(options.transport);
  const appApi = options.appTransport === undefined ? undefined : apiOver(options.appTransport);
  const posts = options.postTransport === undefined ? api : apiOver(options.postTransport);
  const pacer = options.pacer ?? createWritePacer({ clock });
  const webUrl = (options.webUrl ?? DEFAULT_WEB_URL).replace(/\/+$/u, "");
  const botAccount = options.botAccount ?? "app";
  const selfLogins = options.selfLogins ?? [];
  const identity = createIdentity({
    api,
    tokens: options.tokens,
    ...(options.fetchTokens === undefined ? {} : { fetchTokens: options.fetchTokens }),
    ...(options.pushTokens === undefined ? {} : { pushTokens: options.pushTokens }),
    selfLogins,
  });

  const pullReads = createPullRequestReads(api);
  const repoReads = createRepoReads(api, webUrl);
  const deleteBranch = createDeleteBranch(api, repoReads, pacer);
  const reviewWrites = createReviewWrites(api, pullReads, pacer);

  return {
    kind: "github",
    forgeId: options.forgeId,
    instance: webUrl,
    capabilities: githubCapabilities(botAccount),
    writeSpacing: () => pacer.spacing(undefined),
    prs: {
      ...pullReads,
      lastPusher: createLastPusher(api),
      unsignedCommits: createUnsignedCommits(api),
      commits: createPullCommits(api),
      branchChanges: createBranchChanges(api),
      behindBase: createBehindBase(api),
      ...createPullRequestWrites({ api, reads: pullReads, pacer }),
    },
    comments: { ...createCommentReads(api), ...createCommentWrites(posts, pacer) },
    reviews: {
      ...createReviewReads(api),
      approve: (pr, body, guard) => reviewWrites.approve(pr, body, guard),
      // Present exactly when the capability is declared.
      ...(botAccount === "user"
        ? { requestReview: (pr, reviewers) => reviewWrites.requestReview(pr, reviewers) }
        : {}),
    },
    threads: createReviewThreads(api, pacer),
    checks: {
      ...createChecks(api, options.mayWriteContents),
      ...(options.ownChecks === undefined
        ? {}
        : createOwnChecks({
            api: apiOver(options.ownChecks.transport),
            pacer,
            appId: options.ownChecks.appId,
          })),
    },
    repo: { ...repoReads, deleteBranch },
    identity,
    webhooks: {
      ...createGitHubWebhookSource({
        forgeId: options.forgeId,
        defaultForgeId: options.defaultForgeId,
        secrets: options.webhookSecrets,
        selfLogins,
      }),
      ...(appApi === undefined
        ? {}
        : {
            recentDeliveries: async (): Promise<RecentDeliveries> => {
              const page = await appApi.readCapped(
                // Only the App itself may ask this, not the token that reads.
                { method: "GET", path: "/app/hook/deliveries", asWriter: true },
                3,
              );
              return { items: page.items.map(recentDelivery), cutOff: page.cutOff };
            },
          }),
    },
    labels: { ...createLabelReads(api), ...createLabelWrites(posts, pacer) },
    branchSync: createBranchSync(api, pullReads, pacer),
    mergeQueue: createMergeQueue(api, pacer),
    ci: createCi(api),
    ...(options.ciRerunTransport === undefined
      ? {}
      : { ciReruns: createCiReruns(apiOver(options.ciRerunTransport), pacer) }),
    editHistory: createEditHistory(api),
    permissionLookup: createPermissionLookup(api),
    issueSource: createGitHubIssueSource(api),
    issueParts: createGitHubIssueParts(api, pacer, identity),
  };
}

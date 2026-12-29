import type { IssueSource } from "../../../src/forge/types.js";
import type { Actor, ChangedFile, ForgeCapabilities } from "../../../src/forge/types.js";
import type { ForgeKind, PermissionLookup, PullRequest, Sha } from "../../../src/forge/types.js";

/** Capabilities of the fake unless a test overrides them: everything on, so a test opts out of a feature on purpose. */
export const FULL_CAPABILITIES: ForgeCapabilities = {
  labels: true,
  hiddenMarkers: true,
  threadResolve: true,
  drafts: "native",
  mergeHeadGuard: "native",
  mergeQueue: true,
  checks: true,
  requiredChecks: true,
  approvals: "commit-bound",
  webhookAuth: "token-header",
  editHistory: true,
  reviewerRequest: true,
  branchSync: true,
  // The fake does not read issues. MemoryIssueSource covers that contract.
  issueSource: false,
  issueParts: true,
};

/** Construction options for {@link FakeCodeHost}. Every field has an invented default. */
export interface FakeCodeHostOptions {
  readonly kind?: ForgeKind;
  readonly forgeId?: string;
  readonly instance?: string;
  /** Overrides on top of {@link FULL_CAPABILITIES}. Optional services appear exactly when their capability is on. */
  readonly capabilities?: Partial<ForgeCapabilities>;
  readonly botLogin?: string;
  /** Stable account id of the bot, for code that proves a comment is the bot's own by id. */
  readonly botId?: string;
  readonly operatorLogin?: string;
  readonly webhookSecret?: string;
  /** Ids of the accounts the host says may approve. */
  readonly mayApprove?: readonly string[];
  /**
   * Whether the answer about a pull request says that it is in the merge
   * queue. Default false, as on GitHub: there only `mergeability` and the
   * queue itself say it.
   */
  readonly pullSaysQueued?: boolean;
  /** Clone URL of every repository, for tests over a real git repository. */
  readonly cloneUrl?: string;
  /** What the forge says about accounts. Without it the host has no such service. */
  readonly permissionLookup?: PermissionLookup;
  /** What the host says about issues, as a test set it. Without it the host has no such service. */
  readonly issueSource?: IssueSource;
  /** Source of timestamps. Without it each stamped event is one second after the previous one. */
  readonly now?: () => Date;
  /** Optional services that no capability flag governs. All default to true. */
  readonly services?: {
    readonly issues?: boolean;
    readonly graph?: boolean;
    readonly ci?: boolean;
    readonly ciReruns?: boolean;
    /** `reviews.texts`. */
    readonly reviewTexts?: boolean;
  };
}

/** What a test states about a pull request it seeds; the rest is defaulted. */
export interface SeedPr {
  readonly slug?: string;
  readonly number?: number;
  readonly state?: PullRequest["state"];
  readonly draft?: boolean;
  readonly title?: string;
  readonly body?: string;
  readonly author?: string | Actor;
  readonly headBranch?: string;
  readonly headSha?: Sha;
  readonly headIsFork?: boolean;
  readonly baseBranch?: string;
  readonly labels?: readonly string[];
  readonly requestedReviewers?: readonly string[];
  readonly files?: readonly ChangedFile[];
  readonly autoMerge?: boolean;
  readonly maintainerCanModify?: boolean;
}

/** Accepts a login or a full actor. */
export const asActor = (value: string | Actor): Actor =>
  typeof value === "string" ? { login: value } : value;

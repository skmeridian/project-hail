import type { ForgeCapabilities } from "./capabilities.js";
import type { ForgeKind } from "./domain.js";
import type { BranchSync, CiPipelines, CiReruns, EditHistory } from "./optional.js";
import type { MergeQueue, PermissionLookup, RepoGraph } from "./optional.js";
import type { IssueParts } from "./issueParts.js";
import type { IssueSource } from "./issueSource.js";
import type { Checks, Comments, Identity, Issues, Labels, PullRequests } from "./services.js";
import type { RepoMeta, ReviewThreads, Reviews } from "./services.js";
import type { WebhookSource } from "./webhook.js";

/**
 * One configured forge instance. The required members are what the loop
 * cannot run without; the optional ones are probed, and the host uses a
 * portable fallback when one is absent. An optional member is present exactly
 * when the matching {@link ForgeCapabilities} field says so.
 *
 * Rules every adapter follows:
 * - Reads throw `HostError`; they never return a default in place of an answer.
 * - Lists are complete or throw `truncated`.
 * - A write that can race takes the head commit it was decided on.
 * - Ids are opaque strings; only the adapter interprets them.
 * - No credential is ever returned to, or reachable by, an agent.
 */
export interface CodeHost {
  readonly kind: ForgeKind;
  /** The configuration key of this instance. */
  readonly forgeId: string;
  /** Instance base URL; tells a cloud service from a self-hosted one. */
  readonly instance: string;
  readonly capabilities: ForgeCapabilities;
  /**
   * The gap between two writes of the bot's account that holds now, in
   * milliseconds. Absent where the adapter does not space its writes.
   */
  readonly writeSpacing?: () => number;

  readonly prs: PullRequests;
  readonly comments: Comments;
  readonly reviews: Reviews;
  readonly threads: ReviewThreads;
  readonly checks: Checks;
  readonly repo: RepoMeta;
  readonly identity: Identity;
  readonly webhooks: WebhookSource;

  /** Absent where the forge has no pull request labels. */
  readonly labels?: Labels;
  /** Needed only by the planned issue-to-pull-request builder. */
  readonly issues?: Issues;
  /** Reads an issue for that builder. Nothing calls it yet. Present when `issueSource` is set. */
  readonly issueSource?: IssueSource;
  /** Creates the parts of an issue. Nothing calls it yet. Present when `issueParts` is set. */
  readonly issueParts?: IssueParts;
  readonly branchSync?: BranchSync;
  readonly graph?: RepoGraph;
  /** Read-only CI access. */
  readonly ci?: CiPipelines;
  /** Re-running CI: a write, granted separately from reading it. */
  readonly ciReruns?: CiReruns;
  readonly mergeQueue?: MergeQueue;
  readonly editHistory?: EditHistory;
  /** What the forge says about an account. Probed by its presence; it has no capability field. */
  readonly permissionLookup?: PermissionLookup;
}

/** Looks up the `CodeHost` for a forge id. Composition code builds it from configuration. */
export interface ForgeRegistry {
  /** The installation's default forge; its thread keys carry no `@forgeId` suffix. */
  readonly defaultForgeId: string;
  /** Throws when the forge id is not configured. */
  get(forgeId: string): CodeHost;
  ids(): readonly string[];
}

import type { CodeHost, ForgeCapabilities } from "../types.js";
import { createGiteaContext } from "./context.js";
import type { GiteaFlavor, GiteaOptions } from "./context.js";
import { createPermissionLookup } from "./permissions.js";
import type { GiteaPermissionLookup } from "./permissions.js";
import { createLabelProvenance } from "./provenance.js";
import { createGiteaReads } from "./reads.js";
import { createGiteaWebhookSource } from "./webhooks.js";
import { createCommentWrites, createLabelWrites, createReviewWrites } from "./writeMisc.js";
import { createStatusWrites, createThreadWrites, deleteBranch } from "./writeMisc.js";
import { gitCredentials } from "./writeMisc.js";
import type { StatusWrites } from "./writeMisc.js";
import { createBranchSync, createPullWrites } from "./writePulls.js";

/**
 * What this adapter can do, as far as the published references support the
 * claim. Where the documentation leaves a behaviour open the conservative
 * value is declared, so the host uses its portable fallback.
 */
export const GITEA_CAPABILITIES: ForgeCapabilities = {
  labels: true,
  // The references do not say how a comment's HTML comment is rendered.
  hiddenMarkers: false,
  threadResolve: true,
  drafts: "title-prefix",
  // `head_commit_id` is sent, but its refusal is undocumented, so the adapter also re-reads and verifies.
  mergeHeadGuard: "emulated",
  mergeQueue: false,
  checks: true,
  requiredChecks: true,
  approvals: "commit-bound",
  webhookAuth: "hmac-sha256",
  // No documented route reports who last edited a body. The `editHistory` member
  // exists all the same, for label provenance only (who applied a label).
  editHistory: false,
  reviewerRequest: true,
  branchSync: true,
  issueSource: false,
  issueParts: false,
};

/** A Gitea or Forgejo `CodeHost`, plus what the adapter offers beyond the contract. */
export interface GiteaCodeHost extends CodeHost {
  readonly flavor: GiteaFlavor;
  /** Publishes Hail's own commit statuses. */
  readonly statuses: StatusWrites;
  /**
   * Live permission and team reads for the authorization module. `CodeHost`
   * has no member for it, so it is added here; composition code passes it on
   * as the `PermissionLookup`.
   */
  readonly permissionLookup: GiteaPermissionLookup;
}

/**
 * Builds the adapter for one self-hosted Gitea or Forgejo instance. Options
 * are validated here, so a bad base URL stops start-up rather than the first
 * merge. Nothing is requested until a service is called.
 *
 * @throws {TypeError} when an option is malformed.
 */
export function createGiteaCodeHost(options: GiteaOptions): GiteaCodeHost {
  const context = createGiteaContext(options);
  const reads = createGiteaReads(context);
  return {
    kind: "gitea",
    flavor: context.flavor,
    forgeId: context.forgeId,
    instance: context.instance,
    capabilities: GITEA_CAPABILITIES,
    prs: { ...reads.prs, ...createPullWrites(context) },
    comments: { ...reads.comments, ...createCommentWrites(context) },
    labels: { ...reads.labels, ...createLabelWrites(context) },
    reviews: { ...reads.reviews, ...createReviewWrites(context) },
    threads: { ...reads.threads, ...createThreadWrites(context) },
    checks: reads.checks,
    repo: {
      ...reads.repo,
      deleteBranch: (repo, branch, expected) =>
        deleteBranch(context, repo, branch, () => reads.repo.branchHead(repo, branch), expected),
    },
    identity: {
      ...reads.identity,
      gitCredentials: (repo, as) => gitCredentials(context, repo, as),
      // One token kind: the same token, marked for pushing. The write guard withholds it outside live.
      pushCredentials: async (repo, as) => ({
        ...(await gitCredentials(context, repo, as)),
        use: "push",
      }),
    },
    webhooks: createGiteaWebhookSource(
      { forgeId: context.forgeId, defaultForgeId: context.defaultForgeId },
      options.webhookSecrets,
    ),
    branchSync: createBranchSync(context),
    statuses: createStatusWrites(context),
    editHistory: createLabelProvenance(context),
    permissionLookup: createPermissionLookup(context),
  };
}

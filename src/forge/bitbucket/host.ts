import type { Checks, CodeHost, RepoRef, ReviewThreads, Reviews, Sha } from "../types.js";
import { BitbucketClient } from "./client.js";
import { BITBUCKET_CAPABILITIES, resolveBitbucketOptions } from "./config.js";
import { createCommentReads, createReviewReads, createThreadReads } from "./discussion.js";
import type { BitbucketDeps } from "./index.js";
import { createChecks, createIdentity, createRepoReads } from "./meta.js";
import { createPermissionLookup } from "./permissions.js";
import type { BitbucketPermissionLookup } from "./permissions.js";
import { createPullRequestReads } from "./pulls.js";
import { createBitbucketWebhookSource } from "./webhook.js";
import { createBranchDelete, createCommentWrites, createPullRequestWrites } from "./writes.js";
import { createReviewWrites, createThreadWrites, publishStatus } from "./writes.js";
import type { BitbucketReviewWrites, BitbucketStatus, BitbucketThreadWrites } from "./writes.js";

/** Checks, plus publishing Hail's own status, which the common contract has no call for yet. */
export interface BitbucketChecks extends Checks {
  /** Publishes (or replaces, by key) a build status at a full commit id. */
  publish(repo: RepoRef, sha: Sha, status: BitbucketStatus): Promise<void>;
}

/**
 * The Bitbucket Cloud `CodeHost`. It satisfies the common contract; the three
 * narrowed members add Bitbucket calls the contract does not name. It has no
 * `labels`, `branchSync`, `mergeQueue` or `editHistory`, matching the
 * capability declaration.
 */
export interface BitbucketCodeHost extends CodeHost {
  readonly kind: "bitbucket";
  readonly reviews: Reviews & BitbucketReviewWrites;
  readonly threads: ReviewThreads & BitbucketThreadWrites;
  readonly checks: BitbucketChecks;
  /**
   * Live permission reads for the authorization module. `CodeHost` has no
   * member for it, so it is added here; composition code passes it on as the
   * `PermissionLookup`.
   */
  readonly permissionLookup: BitbucketPermissionLookup;
}

/**
 * Builds the adapter for one Bitbucket Cloud instance. Every call goes through
 * `deps.transport`, which owns the credentials; the adapter never sees or
 * builds an authorization header. Throws `HostError("validation")` for a
 * configuration it will not run with.
 */
export function createBitbucketCodeHost(deps: BitbucketDeps): BitbucketCodeHost {
  const options = resolveBitbucketOptions(deps.options);
  const client = new BitbucketClient(deps.transport, options);
  const identity = createIdentity(client, deps.credentials);
  return {
    kind: "bitbucket",
    forgeId: options.forgeId,
    instance: options.apiBase,
    capabilities: BITBUCKET_CAPABILITIES,
    prs: { ...createPullRequestReads(client), ...createPullRequestWrites(client) },
    comments: { ...createCommentReads(client), ...createCommentWrites(client) },
    reviews: { ...createReviewReads(client), ...createReviewWrites(client, identity) },
    threads: { ...createThreadReads(client), ...createThreadWrites(client) },
    checks: {
      ...createChecks(client),
      publish: (repo, sha, status) => publishStatus(client, repo, sha, status),
    },
    repo: { ...createRepoReads(client), ...createBranchDelete(client, createRepoReads(client)) },
    identity,
    webhooks: createBitbucketWebhookSource(options),
    permissionLookup: createPermissionLookup(client),
  };
}

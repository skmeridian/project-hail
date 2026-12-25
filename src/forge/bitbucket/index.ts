import type { Checks, ForgeCapabilities, HttpTransport, Identity } from "../types.js";
import type { WebhookSource } from "../types.js";
import type { BitbucketCredentials } from "./auth.js";
import { BitbucketClient } from "./client.js";
import { BITBUCKET_CAPABILITIES, resolveBitbucketOptions } from "./config.js";
import type { BitbucketOptions } from "./config.js";
import { createCommentReads, createReviewReads, createThreadReads } from "./discussion.js";
import type { CommentReads, ReviewReads, ThreadReads } from "./discussion.js";
import { createChecks, createIdentity, createRepoReads } from "./meta.js";
import type { RepoReads } from "./meta.js";
import { createPullRequestReads } from "./pulls.js";
import type { PullRequestReads } from "./pulls.js";
import { createBitbucketWebhookSource } from "./webhook.js";

export { BITBUCKET_API_BASE, BITBUCKET_CAPABILITIES, BITBUCKET_WEB_BASE } from "./config.js";
export type { BitbucketOptions } from "./config.js";
export { BITBUCKET_GIT_USERNAME, createBitbucketTokenProvider } from "./auth.js";
export type { BitbucketCredential, BitbucketCredentials } from "./auth.js";
export { DEFAULT_RATE_LIMIT_WAIT_MS, bitbucketErrorFromResponse } from "./client.js";
export { createBitbucketWebhookSource, verifyBitbucketSignature } from "./webhook.js";
export { createBitbucketCodeHost } from "./host.js";
export type { BitbucketChecks, BitbucketCodeHost } from "./host.js";
export { createPermissionLookup } from "./permissions.js";
export type { BitbucketAccount, BitbucketPermissionLookup } from "./permissions.js";
export { BITBUCKET_MERGE_STRATEGY } from "./merge.js";
export type { BitbucketReviewWrites, BitbucketStatus, BitbucketThreadWrites } from "./writes.js";

/** What a Bitbucket adapter is built from. The transport carries the credentials; the adapter never sees a header. */
export interface BitbucketDeps {
  readonly transport: HttpTransport;
  readonly options: BitbucketOptions;
  readonly credentials: BitbucketCredentials;
}

/**
 * The read side of the Bitbucket Cloud adapter: everything Hail reads from the
 * forge plus webhook verification and normalisation. It performs no write.
 */
export interface BitbucketReads {
  readonly kind: "bitbucket";
  readonly forgeId: string;
  readonly instance: string;
  readonly capabilities: ForgeCapabilities;
  readonly prs: PullRequestReads;
  readonly comments: CommentReads;
  readonly reviews: ReviewReads;
  readonly threads: ThreadReads;
  readonly checks: Checks;
  readonly repo: RepoReads;
  readonly identity: Identity;
  readonly webhooks: WebhookSource;
}

/** Builds the read side. Throws `HostError("validation")` for a configuration it will not run with. */
export function createBitbucketReads(deps: BitbucketDeps): BitbucketReads {
  const options = resolveBitbucketOptions(deps.options);
  const client = new BitbucketClient(deps.transport, options);
  return {
    kind: "bitbucket",
    forgeId: options.forgeId,
    instance: options.apiBase,
    capabilities: BITBUCKET_CAPABILITIES,
    prs: createPullRequestReads(client),
    comments: createCommentReads(client),
    reviews: createReviewReads(client),
    threads: createThreadReads(client),
    checks: createChecks(client),
    repo: createRepoReads(client),
    identity: createIdentity(client, deps.credentials),
    webhooks: createBitbucketWebhookSource(options),
  };
}

import type { CodeHost, HttpTransport, TokenProvider } from "../types.js";
import { createGitLabApi } from "./api.js";
import { gitlabCapabilities, normaliseBaseUrl } from "./config.js";
import type { GitLabConfig } from "./config.js";
import * as reads from "./reads.js";
import { gitlabMergeTrains, gitlabPipelineReruns, gitlabPipelines } from "./trains.js";
import { createGitLabWebhookSource } from "./webhook.js";
import * as writes from "./writes.js";

/** What the adapter needs from the composition code. */
export interface GitLabDeps {
  /** The shared transport, already bound to this instance's base URL and token provider. */
  readonly transport: HttpTransport;
  /** The same token provider, used only to hand `git` credentials to the host. */
  readonly tokens: TokenProvider;
  readonly now: () => Date;
}

/**
 * Builds the `CodeHost` for one GitLab instance. `mergeQueue` is present
 * exactly when `capabilities.mergeQueue` is true, and no `branchSync` is
 * offered because GitLab's only server-side branch update is a rebase.
 *
 * @throws HostError `validation` for an unacceptable `baseUrl`.
 */
export function createGitLabCodeHost(config: GitLabConfig, deps: GitLabDeps): CodeHost {
  const instance = normaliseBaseUrl(config.baseUrl);
  const api = createGitLabApi({
    transport: deps.transport,
    instance,
    forgeId: config.forgeId,
    ...(config.maxPages === undefined ? {} : { maxPages: config.maxPages }),
  });
  const capabilities = gitlabCapabilities(config);
  const comments = { ...reads.gitlabCommentReads(api), ...writes.gitlabCommentWrites(api) };
  return {
    kind: "gitlab",
    forgeId: config.forgeId,
    instance,
    capabilities,
    prs: { ...reads.gitlabPullRequestReads(api), ...writes.gitlabPullRequestWrites(api) },
    comments,
    reviews: { ...reads.gitlabReviewReads(api), ...writes.gitlabReviewWrites(api, comments) },
    threads: { ...reads.gitlabThreadReads(api), ...writes.gitlabThreadWrites(api) },
    checks: reads.gitlabChecks(api),
    repo: { ...reads.gitlabRepoReads(api), ...writes.gitlabBranchDelete(api) },
    identity: reads.gitlabIdentity(api, {
      ...(config.botUsername === undefined ? {} : { botUsername: config.botUsername }),
      gitToken: async (identity, repo) => (await deps.tokens.token({ repo, identity })).value,
    }),
    webhooks: createGitLabWebhookSource(config, deps.now),
    labels: writes.gitlabLabels(api),
    ci: gitlabPipelines(api),
    ciReruns: gitlabPipelineReruns(api),
    ...(capabilities.mergeQueue ? { mergeQueue: gitlabMergeTrains(api) } : {}),
  };
}

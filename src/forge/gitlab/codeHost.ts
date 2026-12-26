import type { CodeHost, HttpTransport, TokenProvider } from "../types.js";
import { createGitLabApi } from "./api.js";
import { gitlabCapabilities, normaliseBaseUrl } from "./config.js";
import type { GitLabConfig } from "./config.js";
import { gitlabPermissionLookup } from "./permissions.js";
import type { GitLabPermissionLookup } from "./permissions.js";
import { gitlabLabelProvenance } from "./provenance.js";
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
 * The GitLab `CodeHost` plus the live permission lookup the authorization
 * module reads roles through. `CodeHost` has no member for it, so it is added
 * here; composition code passes it on as the `PermissionLookup`.
 */
export interface GitLabCodeHost extends CodeHost {
  readonly permissionLookup: GitLabPermissionLookup;
}

/**
 * Builds the `CodeHost` for one GitLab instance. `mergeQueue` is present
 * exactly when `capabilities.mergeQueue` is true, and no `branchSync` is
 * offered because GitLab's only server-side branch update is a rebase.
 * `editHistory` is present for label provenance only (who applied a label,
 * which `label` consent needs) while the `editHistory` capability stays
 * false: GitLab's REST API does not say who last edited a body.
 *
 * @throws HostError `validation` for an unacceptable `baseUrl`.
 */
export function createGitLabCodeHost(config: GitLabConfig, deps: GitLabDeps): GitLabCodeHost {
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
    repo: {
      ...reads.gitlabRepoReads(api),
      ...writes.gitlabBranchDelete(api, reads.gitlabRepoReads(api)),
    },
    identity: reads.gitlabIdentity(api, {
      ...(config.botUsername === undefined ? {} : { botUsername: config.botUsername }),
      gitToken: async (identity, repo) => (await deps.tokens.token({ repo, identity })).value,
    }),
    webhooks: createGitLabWebhookSource(config, deps.now),
    labels: writes.gitlabLabels(api),
    ci: gitlabPipelines(api),
    ciReruns: gitlabPipelineReruns(api),
    editHistory: gitlabLabelProvenance(api),
    permissionLookup: gitlabPermissionLookup(api),
    ...(capabilities.mergeQueue ? { mergeQueue: gitlabMergeTrains(api) } : {}),
  };
}

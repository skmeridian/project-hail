import type { CodeHost, ForgeCapabilities, HttpTransport, TokenProvider } from "../types.js";
import { AdoCheckReads } from "./checkReads.js";
import { AdoClient } from "./client.js";
import type { AdoClientLimits } from "./client.js";
import type { AdoContext } from "./context.js";
import { AdoConversationReads } from "./conversationReads.js";
import { AdoConversationWrites } from "./conversationWrites.js";
import { AdoIdentity } from "./identity.js";
import type { AdoAccount } from "./identity.js";
import type { AdoLoginSource } from "./mappers.js";
import { AdoPullRequestReads } from "./prReads.js";
import { AdoPullRequestWrites } from "./prWrites.js";
import type { CompletionPolling } from "./prWrites.js";
import { AdoRepoReads } from "./repoReads.js";
import { AdoRepoWrites } from "./repoWrites.js";
import { AdoWebhookSource } from "./webhook.js";
import { webhookAuthKindOf } from "./webhookAuth.js";
import type { AdoWebhookSecrets } from "./webhookAuth.js";

/** Base URL of Azure DevOps Services. */
export const AZURE_DEVOPS_CLOUD = "https://dev.azure.com";

/** Configuration of one Azure DevOps forge instance. */
export interface AzureDevOpsHostConfig {
  readonly forgeId: string;
  readonly defaultForgeId: string;
  /** Instance base URL. Defaults to the cloud service; set it for a self-hosted server. */
  readonly instance?: string;
  /** The account Hail acts as. Its identity id is needed to vote and to arm auto-complete. */
  readonly bot: AdoAccount;
  readonly operator?: AdoAccount;
  readonly loginSource?: AdoLoginSource;
  readonly webhook: {
    readonly secrets: AdoWebhookSecrets;
    readonly organization?: string;
    readonly hintHeader?: string;
  };
}

/** What the adapter needs from the outside. Everything here is an interface with a test double. */
export interface AzureDevOpsHostDeps {
  /** Sends requests to the instance, attaching credentials and throwing `HostError` for error statuses. */
  readonly transport: HttpTransport;
  readonly tokens: TokenProvider;
  readonly now: () => Date;
  readonly sleep: (ms: number) => Promise<void>;
  readonly limits?: Partial<AdoClientLimits>;
  readonly completionPolling?: Partial<CompletionPolling>;
}

/**
 * A `CodeHost` for Azure DevOps plus the two things the forge-neutral
 * contract has no slot for yet: checks scoped to a pull request and
 * publishing a status, and the service's auto-complete.
 */
export interface AzureDevOpsHost extends CodeHost {
  readonly kind: "azure-devops";
  /** Additions to the contract that only this forge offers. */
  readonly extras: {
    readonly checksForPullRequest: AdoCheckReads["forPullRequest"];
    readonly publishStatus: AdoRepoWrites["publishStatus"];
    readonly armAutoComplete: AdoPullRequestWrites["armAutoComplete"];
    readonly disarmAutoComplete: AdoPullRequestWrites["disarmAutoComplete"];
  };
}

/**
 * What Azure DevOps offers, stated conservatively: a capability is claimed
 * only where the vendor documents the behaviour. The merge guard is declared
 * `emulated` because the adapter re-reads the head and verifies the result
 * itself, even though it also names the expected commit in the request.
 */
export function azureDevOpsCapabilities(secrets: AdoWebhookSecrets): ForgeCapabilities {
  return {
    labels: true,
    hiddenMarkers: false,
    threadResolve: true,
    drafts: "native",
    mergeHeadGuard: "emulated",
    mergeQueue: false,
    checks: true,
    requiredChecks: false,
    approvals: "unbound",
    webhookAuth: webhookAuthKindOf(secrets),
    editHistory: false,
    reviewerRequest: true,
    branchSync: false,
    issueSource: false,
    issueParts: false,
  };
}

/** Builds the Azure DevOps `CodeHost`. Throws at once when the webhook has no usable secret. */
export function createAzureDevOpsHost(
  config: AzureDevOpsHostConfig,
  deps: AzureDevOpsHostDeps,
): AzureDevOpsHost {
  const instance = (config.instance ?? AZURE_DEVOPS_CLOUD).replace(/\/+$/u, "");
  const loginSource = config.loginSource ?? "unique-name";
  const client = new AdoClient(deps.transport, {
    now: deps.now,
    ...(deps.limits === undefined ? {} : { limits: deps.limits }),
  });
  const ctx: AdoContext = { client, forgeId: config.forgeId, instance, loginSource };

  const prReads = new AdoPullRequestReads(ctx);
  const prWrites = new AdoPullRequestWrites(
    ctx,
    prReads,
    config.bot.id,
    deps.sleep,
    deps.completionPolling,
  );
  const talkReads = new AdoConversationReads(ctx);
  const talkWrites = new AdoConversationWrites(ctx, prReads, talkReads, config.bot.id);
  const checks = new AdoCheckReads(ctx, prReads);
  const repoReads = new AdoRepoReads(ctx, prReads);
  const repoWrites = new AdoRepoWrites(ctx, prReads);

  return {
    kind: "azure-devops",
    forgeId: config.forgeId,
    instance,
    capabilities: azureDevOpsCapabilities(config.webhook.secrets),
    prs: {
      get: (pr) => prReads.get(pr),
      list: (repo, filter) => prReads.list(repo, filter),
      mergeability: (pr) => prReads.mergeability(pr),
      size: (pr) => prReads.size(pr),
      files: (pr) => prReads.files(pr),
      diff: (pr) => prReads.diff(pr),
      create: (repo, input) => prWrites.create(repo, input),
      update: (pr, patch) => prWrites.update(pr, patch),
      setDraft: (pr, draft) => prWrites.setDraft(pr, draft),
      merge: (pr, options) => prWrites.merge(pr, options),
    },
    comments: {
      post: (target, body, options) => talkWrites.post(target, body, options),
      list: (target, options) => talkReads.comments(target, options),
      get: (repo, commentId, target) => talkReads.comment(repo, commentId, target),
    },
    reviews: {
      list: (pr) => talkReads.reviews(pr),
      approve: (pr, body, options) => talkWrites.approve(pr, body, options),
      approvals: (pr) => talkReads.approvals(pr),
      requestReview: (pr, logins, options) => talkWrites.requestReview(pr, logins, options),
    },
    threads: {
      list: (pr) => talkReads.threads(pr),
      reply: (pr, threadId, body) => talkWrites.reply(pr, threadId, body),
      setResolved: (pr, threadId, resolved) => talkWrites.setResolved(pr, threadId, resolved),
    },
    checks: { atCommit: (repo, sha) => checks.atCommit(repo, sha) },
    repo: {
      stableId: (repo) => repoReads.stableId(repo),
      defaultBranch: (repo) => repoReads.defaultBranch(repo),
      branchHead: (repo, branch) => repoReads.branchHead(repo, branch),
      deleteBranch: (repo, branch, expected) => repoWrites.deleteBranch(repo, branch, expected),
      cloneUrl: (repo) => repoReads.cloneUrl(repo),
      prHeadRefspec: (pr) => repoReads.prHeadRefspec(pr),
      webUrl: (target) => repoReads.webUrl(target),
    },
    identity: new AdoIdentity(
      { bot: config.bot, ...(config.operator === undefined ? {} : { operator: config.operator }) },
      loginSource,
      deps.tokens,
      client,
    ),
    webhooks: new AdoWebhookSource({
      forgeId: config.forgeId,
      defaultForgeId: config.defaultForgeId,
      secrets: config.webhook.secrets,
      loginSource,
      ...(config.webhook.organization === undefined
        ? {}
        : { organization: config.webhook.organization }),
      ...(config.webhook.hintHeader === undefined ? {} : { hintHeader: config.webhook.hintHeader }),
    }),
    labels: {
      list: (target) => prReads.labels({ repo: target.repo, number: target.number }),
      add: (target, labels) => repoWrites.addLabels(target, labels),
      remove: (target, labels) => repoWrites.removeLabels(target, labels),
      ensure: () => repoWrites.ensureLabel(),
    },
    extras: {
      checksForPullRequest: (pr) => checks.forPullRequest(pr),
      publishStatus: (pr, status) => repoWrites.publishStatus(pr, status),
      armAutoComplete: (pr, options) => prWrites.armAutoComplete(pr, options),
      disarmAutoComplete: (pr) => prWrites.disarmAutoComplete(pr),
    },
  };
}

import { HostError } from "../types.js";
import type { ForgeCapabilities } from "../types.js";

/** The instance used when no `base_url` is configured. */
export const GITLAB_COM = "https://gitlab.com";

/** How inbound webhooks from this instance are authenticated. At least one secret must be set to accept any. */
export interface GitLabWebhookConfig {
  /** The webhook's secret token, compared with the `X-Gitlab-Token` header. */
  readonly secretToken?: string;
  /** The webhook's signing token (`whsec_…`), used to check the `webhook-signature` header. */
  readonly signingToken?: string;
  /** How far a signed request's timestamp may be from now, in seconds. Default 300. */
  readonly toleranceSeconds?: number;
}

/** Configuration of one GitLab instance (gitlab.com or self-managed). */
export interface GitLabConfig {
  /** The key of this instance under `forges` in the configuration. */
  readonly forgeId: string;
  /** The installation's default forge; decides whether thread keys and delivery ids carry the forge id. */
  readonly defaultForgeId: string;
  /** Instance URL, with any relative URL root and without `/api/v4`. Default: gitlab.com. */
  readonly baseUrl?: string;
  readonly webhook: GitLabWebhookConfig;
  /** The bot account's username when known up front; otherwise learned from the first `whoami`. */
  readonly botUsername?: string;
  /** Use merge trains as the merge queue. Needs a tier that has them; off by default. */
  readonly mergeTrains?: boolean;
  /** Upper bound on pages read for one list (100 items each). Beyond it the list is `truncated`. Default 50. */
  readonly maxPages?: number;
}

/**
 * The instance URL in canonical form: `https`, no query, no fragment, no
 * trailing slash, no embedded credentials. Plain `http` is accepted only for
 * a loopback host, so a token is never sent in clear text over a network.
 *
 * @throws HostError `validation` when the URL is not acceptable.
 */
export function normaliseBaseUrl(baseUrl: string | undefined): string {
  let url: URL;
  try {
    url = new URL(baseUrl ?? GITLAB_COM);
  } catch {
    throw new HostError("validation", "the GitLab base_url is not a URL");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new HostError("validation", "the GitLab base_url must use https");
  }
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new HostError(
      "validation",
      "the GitLab base_url must not carry credentials, a query or a fragment",
    );
  }
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

/**
 * What the GitLab adapter can do with this configuration. Declared from
 * documented behaviour only: approvals are `unbound` because the approvals
 * API does not return the commit an approval was given on, and there is no
 * server-side branch update that merges (GitLab only offers a rebase, which
 * Hail never uses).
 */
export function gitlabCapabilities(config: GitLabConfig): ForgeCapabilities {
  return {
    labels: true,
    hiddenMarkers: true,
    threadResolve: true,
    drafts: "title-prefix",
    mergeHeadGuard: "native",
    mergeQueue: config.mergeTrains === true,
    checks: true,
    requiredChecks: false,
    approvals: "unbound",
    webhookAuth: config.webhook.signingToken !== undefined ? "hmac-sha256" : "token-header",
    editHistory: false,
    reviewerRequest: true,
    branchSync: false,
    issueSource: false,
    issueParts: false,
  };
}

import type { WebhookSource } from "../types.js";
import type { GitLabConfig } from "./config.js";
import { parseGitLabWebhook } from "./webhookParse.js";
import { verifyGitLabWebhook } from "./webhookVerify.js";

/**
 * The `WebhookSource` of one GitLab instance. `verify` authenticates the raw
 * bytes in constant time and never throws; `parse` is for verified requests
 * only. `now` is injected so the signature's replay window is testable.
 */
export function createGitLabWebhookSource(
  config: Pick<GitLabConfig, "forgeId" | "defaultForgeId" | "webhook">,
  now: () => Date,
): WebhookSource {
  return {
    verify: (rawBody, headers) => verifyGitLabWebhook(rawBody, headers, config.webhook, now()),
    parse: (rawBody, headers) => parseGitLabWebhook(rawBody, headers, config),
  };
}

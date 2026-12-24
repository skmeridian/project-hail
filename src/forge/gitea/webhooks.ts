import type { NormalisedEvent, WebhookHeaders, WebhookSource } from "../types.js";
import { parseGiteaWebhook } from "./webhookParse.js";
import type { WebhookScope } from "./webhookParse.js";
import { verifyGiteaSignature } from "./webhookVerify.js";

/**
 * The webhook source of one Gitea or Forgejo instance. The caller keeps the
 * contract's order: `verify` over the raw bytes first, `parse` only after it
 * returned true.
 */
export function createGiteaWebhookSource(
  scope: WebhookScope,
  secrets: readonly string[],
): WebhookSource {
  const held = [...secrets];
  return {
    verify: (rawBody: Uint8Array, headers: WebhookHeaders): boolean =>
      verifyGiteaSignature(rawBody, headers, held),
    parse: (rawBody: Uint8Array, headers: WebhookHeaders): NormalisedEvent | null =>
      parseGiteaWebhook(rawBody, headers, scope),
  };
}

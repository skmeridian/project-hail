import { createHash, timingSafeEqual } from "node:crypto";

import type { WebhookAuthKind, WebhookHeaders } from "../types.js";

/**
 * How an Azure DevOps service hook proves itself. The service does not sign
 * deliveries; a web hook subscription can only be given HTTP basic
 * credentials and extra request headers. Either or both can be configured;
 * when both are, both must match.
 */
export interface AdoWebhookSecrets {
  /** The basic credentials entered on the subscription. */
  readonly basic?: { readonly username: string; readonly password: string };
  /** A header added on the subscription (`name:value`), used as a shared secret. */
  readonly header?: { readonly name: string; readonly value: string };
}

/** Shortest secret accepted. A shorter one is refused at start-up rather than weakly enforced. */
export const MIN_WEBHOOK_SECRET_LENGTH = 16;

/**
 * Checks the configuration once, at composition time. Throws when no
 * mechanism is configured or a secret is too short, so an installation can
 * never run with an endpoint that accepts every request.
 */
export function assertWebhookSecrets(secrets: AdoWebhookSecrets): void {
  if (secrets.basic === undefined && secrets.header === undefined) {
    throw new TypeError(
      "Azure DevOps webhook authentication needs basic credentials, a secret header, or both",
    );
  }
  if (secrets.basic !== undefined) {
    if (secrets.basic.username.includes(":")) {
      throw new TypeError("the webhook basic username must not contain a colon");
    }
    if (secrets.basic.password.length < MIN_WEBHOOK_SECRET_LENGTH) {
      throw new TypeError(
        `the webhook basic password needs at least ${String(MIN_WEBHOOK_SECRET_LENGTH)} characters`,
      );
    }
  }
  if (secrets.header !== undefined) {
    if (!/^[A-Za-z0-9-]+$/u.test(secrets.header.name)) {
      throw new TypeError("the webhook secret header name must be letters, digits and hyphens");
    }
    if (secrets.header.value.length < MIN_WEBHOOK_SECRET_LENGTH) {
      throw new TypeError(
        `the webhook secret header value needs at least ${String(MIN_WEBHOOK_SECRET_LENGTH)} characters`,
      );
    }
  }
}

/** The capability value for a configuration: basic credentials win the label when both are set. */
export function webhookAuthKindOf(secrets: AdoWebhookSecrets): WebhookAuthKind {
  if (secrets.basic !== undefined) return "basic-auth";
  return secrets.header !== undefined ? "token-header" : "none";
}

/**
 * Compares two secrets without leaking where they differ or how long the
 * expected one is: both are hashed to a fixed length first, then compared in
 * constant time.
 *
 * SHA-256 is right here although one of the values may be a password: neither
 * hash is stored or leaves this function, so there is nothing to guess against
 * and a slow password hash would protect nothing.
 */
export function secretsEqual(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function basicToken(header: string | undefined): string | null {
  if (header === undefined) return null;
  const match = /^basic[ \t]+([A-Za-z0-9+/=_-]+)[ \t]*$/iu.exec(header);
  return match?.[1] ?? null;
}

/**
 * True only when every configured mechanism matches. Every configured check
 * is evaluated even after one fails, so the time taken does not reveal which
 * one was wrong. Never throws.
 */
export function verifyAdoWebhook(secrets: AdoWebhookSecrets, headers: WebhookHeaders): boolean {
  try {
    let configured = 0;
    let ok = true;
    if (secrets.basic !== undefined) {
      configured += 1;
      const expected = Buffer.from(
        `${secrets.basic.username}:${secrets.basic.password}`,
        "utf8",
      ).toString("base64");
      const presented = basicToken(headers["authorization"]);
      ok = secretsEqual(presented ?? "", expected) && presented !== null && ok;
    }
    if (secrets.header !== undefined) {
      configured += 1;
      const presented = headers[secrets.header.name.toLowerCase()];
      ok = secretsEqual(presented ?? "", secrets.header.value) && presented !== undefined && ok;
    }
    return configured > 0 && ok;
  } catch {
    return false;
  }
}

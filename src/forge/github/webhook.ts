import { isValidForgeId } from "../../util/threadKey.js";
import { HostError, singleHeader } from "../types.js";
import type { NormalisedEvent, WebhookHeaders, WebhookSource } from "../types.js";
import { normaliseGitHubEvent } from "./events.js";
import { canonicalLogin } from "./types.js";
import { SIGNATURE_HEADER, verifyGitHubSignature } from "./signature.js";

/** The header naming the event type (lower-case, as Node reports it). */
export const EVENT_HEADER = "x-github-event";
/** The header carrying the globally unique delivery id. */
export const DELIVERY_HEADER = "x-github-delivery";

/** Configuration of the GitHub {@link WebhookSource}. */
export interface GitHubWebhookOptions {
  /** The configuration key of this forge instance. */
  readonly forgeId: string;
  /** The installation's default forge; its delivery ids and thread keys carry no forge prefix. */
  readonly defaultForgeId: string;
  /**
   * Webhook secrets. At least one non-empty secret is required; more than one
   * lets a secret be rotated without dropping deliveries.
   */
  readonly secrets: readonly string[];
  /**
   * Logins of the bot's own identities (the App's `name[bot]` account and any
   * operator account it writes as). Events they cause are flagged
   * `selfAuthored` so the bot's own writes never trigger work.
   */
  readonly selfLogins?: readonly string[];
  /**
   * Stable account ids of the same identities. Prefer these: a login can be
   * renamed, an id cannot. An event is self-authored when either matches.
   */
  readonly selfAccountIds?: readonly string[];
  /** Intake gate for issue comments and lifecycle events. */
  readonly buildLook?: boolean;
}

// A delivery id is a GUID today; the pattern only keeps separators and
// whitespace out of a value that becomes a database key.
const DELIVERY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

/**
 * Builds the GitHub webhook source.
 *
 * Invariants:
 * - `verify` checks the HMAC over the raw bytes and never throws; `parse`
 *   must be called only after it returned true.
 * - Without a secret there is no way to tell a real delivery from a forged
 *   one, so construction fails instead of accepting everything.
 * - `parse` reads only the small set of fields the normalised event keeps;
 *   the raw payload is never stored or passed on.
 * - An event caused by one of the bot's own identities is flagged, so the
 *   bot's own writes can never start work by themselves.
 *
 * @throws {TypeError} when no usable secret or an invalid forge id is given.
 */
export function createGitHubWebhookSource(options: GitHubWebhookOptions): WebhookSource {
  const secrets = options.secrets.filter((secret) => secret !== "");
  if (secrets.length === 0) {
    throw new TypeError("the GitHub webhook source needs at least one non-empty secret");
  }
  if (!isValidForgeId(options.forgeId) || !isValidForgeId(options.defaultForgeId)) {
    throw new TypeError("the GitHub webhook source needs valid forge ids");
  }
  const selfLogins = new Set(
    (options.selfLogins ?? []).map(canonicalLogin).filter((l) => l !== ""),
  );
  const selfAccountIds = new Set(options.selfAccountIds ?? []);
  const prefix = options.forgeId === options.defaultForgeId ? "" : `${options.forgeId}:`;

  return {
    verify(rawBody: Uint8Array, headers: WebhookHeaders): boolean {
      try {
        // A signature header sent twice leaves no safe choice of which to check.
        const signature = singleHeader(headers, SIGNATURE_HEADER);
        return signature !== null && verifyGitHubSignature(rawBody, signature, secrets);
      } catch {
        return false;
      }
    },

    parse(rawBody: Uint8Array, headers: WebhookHeaders): NormalisedEvent | null {
      const event = singleHeader(headers, EVENT_HEADER);
      const delivery = singleHeader(headers, DELIVERY_HEADER);
      if (event === null || delivery === null) {
        throw new HostError("validation", "github webhook: missing event or delivery header");
      }
      if (!DELIVERY_ID_RE.test(delivery)) {
        throw new HostError("validation", "github webhook: malformed delivery id");
      }
      let body: unknown;
      try {
        // `fatal` rejects invalid UTF-8 instead of silently replacing bytes.
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawBody));
      } catch (err) {
        // A hook configured for form encoding lands here: only JSON is supported.
        throw new HostError("validation", "github webhook: body is not JSON", undefined, {
          cause: err,
        });
      }
      return normaliseGitHubEvent({
        event,
        deliveryId: `${prefix}${delivery}`,
        body,
        forgeId: options.forgeId,
        defaultForgeId: options.defaultForgeId,
        selfLogins,
        selfAccountIds,
        ...(options.buildLook === undefined ? {} : { buildLook: options.buildLook }),
      });
    },
  };
}

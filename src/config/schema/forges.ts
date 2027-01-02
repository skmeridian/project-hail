import { z } from "zod";
import {
  account,
  accountId,
  count,
  duration,
  httpUrl,
  positiveInt,
  secretRef,
  text,
} from "./primitives.js";

/** The code-host products a forge entry may name. Mirrors `ForgeKind` in the forge contract. */
export const FORGE_KINDS = ["github", "gitlab", "azure-devops", "bitbucket", "gitea"] as const;

/**
 * How Hail proves its identity to one forge. Every credential is a secret
 * reference; the token itself never appears in configuration.
 *
 * - `app`: an installed application with a private key (short-lived tokens).
 * - `token`: an access token of a bot account (personal, project, group,
 *   workspace or repository token, or an app password with `username`).
 * - `service-principal`: a directory application with a client secret.
 */
const forgeAuth = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("app"),
    app_id: z.union([positiveInt, secretRef]),
    private_key: secretRef,
    installation_id: z.union([positiveInt, secretRef]).optional(),
  }),
  z.strictObject({
    type: z.literal("token"),
    token: secretRef,
    /**
     * A second token of the same bot account that can only read. When set,
     * every read and every clone uses it, and `token` is used for writes only.
     */
    read_token: secretRef.optional(),
    /**
     * True: a worker clones with `read_token` although nothing proves that
     * it cannot write. GitHub does not tell what a fine-grained token may do.
     * Off by default; a token that is seen to write is refused all the same.
     */
    accept_unproven_read_token: z.boolean().default(false),
    username: text.optional(),
  }),
  z.strictObject({
    type: z.literal("service-principal"),
    tenant_id: z.union([text, secretRef]),
    client_id: z.union([text, secretRef]),
    client_secret: secretRef,
  }),
]);

/** Inbound webhooks for one forge. A secret is mandatory while they are enabled: an unverifiable request is never parsed. */
const webhook = z
  .strictObject({
    enabled: z.boolean().default(true),
    secret: secretRef.optional(),
    /** The secret before a rotation. Deliveries signed with it are accepted too, until it is removed here. */
    previous_secret: secretRef.optional(),
  })
  .prefault({});

/** The polling ingest: the forge-neutral baseline where inbound webhooks cannot be received. */
const polling = z
  .strictObject({
    enabled: z.boolean().default(false),
    interval: duration.default("2m"),
    lookback: duration.default("1h"),
    /** Without webhooks: how soon a merge that waits for checks asks for them again. */
    checks_interval: duration.default("5m"),
  })
  .prefault({});

/** Pacing of calls to the forge, so the bot stays inside the forge's limits. */
const pacing = z
  .strictObject({
    /** Minimum gap between two writes. */
    write_spacing: duration.default("1s"),
    /** Requests kept for finishing what was begun: with fewer left, no new work starts. */
    min_remaining: count.default(100),
  })
  .prefault({});

/** One forge instance. One installation may serve several, cloud or self-hosted. */
export const forge = z.strictObject({
  kind: z.enum(FORGE_KINDS),
  /** The API base URL of a self-hosted instance. Omitted: the vendor's cloud. */
  base_url: httpUrl.optional(),
  auth: forgeAuth,
  /** The bot account's login, needed to recognise its own activity and for `reviewer` consent. */
  bot_login: text.optional(),
  /**
   * The bot account's stable id. Required: Hail recognises its own writes,
   * comments and review requests by this and never by `bot_login`, so
   * without it the bot could not tell its own activity from anyone else's.
   */
  bot_id: accountId,
  /** A human account's token, used only where a forge or an external reviewer ignores bot accounts. */
  operator_token: secretRef.optional(),
  /**
   * Whether Hail may start failed CI runs again on this forge. GitHub only.
   * Off by default: the permission it needs allows an app much more than that.
   */
  allow_ci_reruns: z.boolean().default(false),
  /**
   * Accounts of other bots on this forge (a co-tenant bot, a dependency
   * updater). They count as bots by id or by login, their comments are never
   * commands, and nothing they post is trusted.
   */
  foreign_bots: z.array(account).default([]),
  webhook,
  polling,
  pacing,
});

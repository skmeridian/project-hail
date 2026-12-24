import type { ForgeKind } from "./domain.js";

/** How a forge proves a webhook is authentic. `none` means inbound webhooks cannot be trusted; use polling. */
export type WebhookAuthKind = "hmac-sha256" | "token-header" | "basic-auth" | "none";

/**
 * What one forge adapter can do. Declared by the adapter, printed as a table
 * at startup, and consulted wherever a mechanism has a portable fallback.
 * A configuration that needs a missing capability is refused at startup, not
 * discovered at the first merge.
 */
export interface ForgeCapabilities {
  /** Pull requests can carry labels. Without it, `label` consent is unavailable. */
  readonly labels: boolean;
  /** Hidden HTML comments survive in comment bodies. Markers are a mirror only; state is in the database. */
  readonly hiddenMarkers: boolean;
  /** The forge can mark a review thread resolved. Without it the host replies and records resolution itself. */
  readonly threadResolve: boolean;
  /** How drafts are expressed. */
  readonly drafts: "native" | "title-prefix" | "none";
  /**
   * `native`: the merge call takes the expected head and the forge enforces it.
   * `emulated`: the adapter re-reads the head immediately before merging and verifies the result after.
   */
  readonly mergeHeadGuard: "native" | "emulated";
  readonly mergeQueue: boolean;
  /** Check results can be read at a commit. */
  readonly checks: boolean;
  /** `commit-bound`: approvals name the commit. `unbound`: they do not. `none`: no approvals. */
  readonly approvals: "commit-bound" | "unbound" | "none";
  readonly webhookAuth: WebhookAuthKind;
  /** The forge reports who last edited a body. Without it, body trust falls back to the author. */
  readonly editHistory: boolean;
  /** The bot account can be requested as a reviewer or assigned; basis of `reviewer` consent. */
  readonly reviewerRequest: boolean;
  /** The forge can update a pull request branch from its base server-side. */
  readonly branchSync: boolean;
}

/** How a human opts a pull request in. */
export type ConsentMode = "label" | "reviewer" | "command" | "branch";

/**
 * The configured consent policy. Whatever the mode, consent is read fresh
 * before every side effect and an unreadable or ambiguous answer means
 * "no consent".
 *
 * - `label`: the pull request carries the label.
 * - `reviewer`: the bot account is a requested reviewer or assignee.
 * - `command`: a trusted author commented the `on` tag (and no later `off` tag); the state is stored by Hail.
 * - `branch`: the head branch matches the pattern.
 */
export type ConsentPolicy =
  | { readonly mode: "label"; readonly label: string }
  | { readonly mode: "reviewer" }
  | { readonly mode: "command"; readonly on: string; readonly off: string }
  | { readonly mode: "branch"; readonly pattern: string };

/** One row of the startup capability table. */
export interface CapabilityRow {
  readonly forgeId: string;
  readonly kind: ForgeKind;
  readonly capability: keyof ForgeCapabilities;
  readonly value: string;
  /** What Hail does instead when the capability is missing, or null when nothing is needed. */
  readonly fallback: string | null;
}

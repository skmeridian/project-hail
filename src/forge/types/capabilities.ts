import type { Actor, ForgeKind, IsoTime } from "./domain.js";

/**
 * How a forge proves a webhook is authentic.
 *
 * Only `hmac-sha256` authenticates the BODY: the signature is computed over
 * the bytes, so a verified request's content is what the forge sent.
 * `token-header` and `basic-auth` prove only that the sender knows a shared
 * secret; the secret travels with every request, is the same for every
 * request, and says nothing about the bytes, so anyone who has seen one
 * request (a proxy, a log) can send any body. `none` proves nothing.
 *
 * For those three kinds an event is therefore only a wake-up call. Nothing in
 * it may be believed until confirmed: the installation must either run the
 * polling ingest as the source of events, or have every handler re-read the
 * event's subject from the forge before any decision, and startup refuses a
 * configuration that does neither. See {@link webhookAuthenticatesBody}.
 */
export type WebhookAuthKind = "hmac-sha256" | "token-header" | "basic-auth" | "none";

/**
 * True only when a verified webhook of this kind proves its body came from
 * the forge unchanged. False means: confirm by polling or by re-reading.
 */
export function webhookAuthenticatesBody(kind: WebhookAuthKind): boolean {
  return kind === "hmac-sha256";
}

/** How an installation makes up for a webhook kind that does not authenticate the body. */
export type WebhookConfirmation = "polling" | "re-read";

/**
 * Checks a forge's webhook setup. @returns null when it is acceptable, or a
 * host-written reason to refuse the configuration at startup.
 *
 * Invariant: a webhook whose body is not authenticated is accepted only with
 * a declared confirmation; there is no way to configure "believe it anyway".
 */
export function checkWebhookAuth(
  kind: WebhookAuthKind,
  confirmation: WebhookConfirmation | null,
): string | null {
  if (webhookAuthenticatesBody(kind) || confirmation !== null) return null;
  return `webhook authentication "${kind}" does not authenticate the request body; configure polling or re-read confirmation`;
}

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
   *
   * The emulated guard is a NARROWER guarantee: a push that lands between the
   * re-read and the merge is merged and only detected afterwards (and then
   * reported with a notice), not prevented. Automatic merging on such a forge
   * therefore needs merge mode `manual` or the explicit
   * `allow_emulated_head_guard` opt-in; see {@link headGuardAllowsAutoMerge}.
   */
  readonly mergeHeadGuard: "native" | "emulated";
  readonly mergeQueue: boolean;
  /** Check results can be read at a commit. */
  readonly checks: boolean;
  /** The forge names the checks a branch requires (`checks.requiredFor`), also those that have not reported. */
  readonly requiredChecks: boolean;
  /** `commit-bound`: approvals name the commit. `unbound`: they do not. `none`: no approvals. */
  readonly approvals: "commit-bound" | "unbound" | "none";
  readonly webhookAuth: WebhookAuthKind;
  /** The forge reports who last edited a body. Without it, body trust falls back to the author. */
  readonly editHistory: boolean;
  /** The bot account can be requested as a reviewer or assigned; basis of `reviewer` consent. */
  readonly reviewerRequest: boolean;
  /** The forge can update a pull request branch from its base server-side. */
  readonly branchSync: boolean;
  /**
   * Issues can be read: an open list by label, and one issue with its editors,
   * label appliers and comments. The build look handler reads it. Without it the builder
   * cannot be turned on.
   */
  readonly issueSource: boolean;
  /**
   * The parts of an issue can be created, found by a marker, linked to the
   * parent and closed. The split handler calls create and link only for stored split rows.
   */
  readonly issueParts: boolean;
}

/**
 * Whether Hail may merge by itself on a forge with this head guard. `native`
 * always may; `emulated` only when the operator accepted the narrower
 * guarantee explicitly. Otherwise the configuration is refused at startup or
 * the merge is left to a human.
 */
export function headGuardAllowsAutoMerge(
  guard: ForgeCapabilities["mergeHeadGuard"],
  allowEmulatedHeadGuard: boolean,
): boolean {
  return guard === "native" || allowEmulatedHeadGuard;
}

/** How a human opts a pull request in. */
export type ConsentMode = "label" | "reviewer" | "command" | "branch";

/**
 * The configured consent policy. Whatever the mode, consent is read fresh
 * immediately before every side effect and an unreadable or ambiguous answer
 * means "no consent". A withdrawal that races a call already in flight cannot
 * be prevented; it is detected by the read after the call and reported with a notice.
 *
 * - `label`: the pull request carries the label AND the forge says who put
 *   it there: an account that may opt a pull request in, now. A label is not
 *   consent by existing. On most forges anyone with triage rights, an
 *   automation or another bot can add one, so the consent read returns a
 *   {@link ConsentGrant} and the decision is made on its actor. A label
 *   applied by an account without the required role, by the bot itself, or
 *   by nobody the forge can name is not consent, and a grant that cannot be
 *   read is no consent. Where the forge cannot say who applied a label
 *   (`EditHistory.labelAppliedBy` is absent), `label` consent grants nothing
 *   and startup refuses it; use another mode.
 * - `reviewer`: the bot account is a requested reviewer or assignee.
 * - `command`: a trusted author commented the `on` tag (and no later `off` tag); the state is stored by Hail.
 * - `branch`: the head branch matches the pattern.
 */
export type ConsentPolicy =
  | { readonly mode: "label"; readonly label: string }
  | { readonly mode: "reviewer" }
  | { readonly mode: "command"; readonly on: string; readonly off: string }
  | { readonly mode: "branch"; readonly pattern: string };

/**
 * Who gave consent and when, as the forge recorded it.
 *
 * Invariant: `actor.id` is the forge's stable account id and is always
 * present; a grant whose actor cannot be identified by id is not a grant.
 * The role check uses the role the account holds NOW, not the one it held at
 * `at`. A read that cannot produce this (an error, a rate limit, a truncated
 * event list) means no consent.
 */
export interface ConsentGrant {
  readonly actor: Actor & { readonly id: string };
  /** When the signal was applied. Commands issued before it predate the opt-in and do not count. */
  readonly at: IsoTime;
}

/** One row of the startup capability table. */
export interface CapabilityRow {
  readonly forgeId: string;
  readonly kind: ForgeKind;
  readonly capability: keyof ForgeCapabilities;
  readonly value: string;
  /** What Hail does instead when the capability is missing, or null when nothing is needed. */
  readonly fallback: string | null;
}

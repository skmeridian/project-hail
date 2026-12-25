import type { Actor, ConsentGrant, ConsentMode } from "../../forge/types.js";
import type { IsoTime, PullRequest } from "../../forge/types.js";
import type { ConsentState, Readable } from "../types.js";
import { readable, unreadable } from "../types.js";

/**
 * Why a consent decision came out as it did. Stable lowercase codes.
 *
 * - `granted`: the opt-in was positively observed and the author is trusted.
 * - `author-untrusted`: the author is not on the allowlist; nothing else was looked at.
 * - `not-opted-in`: the policy's signal is absent.
 * - `granter-untrusted`: `label` mode, the label is present, and the account
 *   that applied it may not opt a pull request in (or is the bot, or the
 *   forge named nobody). A label is not consent by existing.
 * - `opted-out`: `command` mode, and the newest command is the `off` tag.
 * - `unreadable` / `rate-limited`: a needed fact could not be read; consent is treated as absent.
 * - `policy-invalid`: the policy itself cannot be evaluated (empty label, bad pattern, unknown mode).
 */
export type ConsentReason =
  | "granted"
  | "author-untrusted"
  | "not-opted-in"
  | "granter-untrusted"
  | "opted-out"
  | "unreadable"
  | "rate-limited"
  | "policy-invalid";

/**
 * The answer to "may Hail act on this pull request right now?".
 * `granted` is true only for reason `granted`, which also implies a trusted
 * author; every other reason, including every failure to read, is a "no".
 * A decision is valid only for a side effect performed right after it.
 */
export interface ConsentDecision {
  readonly mode: ConsentMode;
  readonly granted: boolean;
  readonly authorTrusted: boolean;
  readonly reason: ConsentReason;
  /** Host-written detail for logs. Never contains untrusted text. */
  readonly detail?: string;
  /** Set for `rate-limited` when the forge stated a reset time. */
  readonly retryAt?: Date;
}

/**
 * The stored opt-in state of one pull request under `command` consent: the
 * newest command a trusted author issued. `by` is re-checked against the
 * allowlist on every evaluation, so removing someone from the allowlist also
 * withdraws the consent they gave.
 */
export interface CommandConsentRecord {
  readonly threadKey: string;
  readonly state: "on" | "off";
  /** Login of the trusted author who issued the command. */
  readonly by: string;
  readonly commentId: string;
  /** When the comment was created, as the forge reported it. */
  readonly at: IsoTime;
}

/** What the store holds for one thread. `stale: true` means a refresh started and has not finished. */
export interface CommandConsentEntry {
  readonly record: CommandConsentRecord | null;
  readonly stale: boolean;
}

/**
 * Durable state for `command` consent. Rows live in Postgres (one row per
 * thread key: record columns plus a `stale` flag); an in-memory fake exists
 * for tests.
 *
 * Invariant: between `markStale` and the next `set`, `get` reports
 * `stale: true`, and a stale entry is read as "consent unreadable". A refresh
 * that fails half-way therefore leaves consent closed, never left over.
 */
export interface CommandConsentStore {
  /** The entry for a thread; `{ record: null, stale: false }` when nothing is stored. */
  get(threadKey: string): Promise<CommandConsentEntry>;
  /** Marks the entry as being refreshed. Idempotent. */
  markStale(threadKey: string): Promise<void>;
  /** Stores the result of a completed refresh (null: no command in force) and clears `stale`. */
  set(threadKey: string, record: CommandConsentRecord | null): Promise<void>;
}

/**
 * The facts a consent decision is made from, each with its own readability.
 * A mode reads only the facts it needs; the others may be left unreadable.
 * Every value here was read from the forge or the store just now, never taken
 * from an event payload.
 */
export interface ConsentFacts {
  /** Login of the pull request's author. Needed by every mode. */
  readonly author: Readable<string>;
  readonly labels: Readable<readonly string[]>;
  /**
   * Who applied the consent label, read from the forge. Null: the forge
   * named nobody. Needed by `label` mode only, and only when the label is
   * present; unreadable means no consent.
   */
  readonly labelGrant: Readable<ConsentGrant | null>;
  readonly requestedReviewers: Readable<readonly Actor[]>;
  readonly headBranch: Readable<string>;
  readonly command: Readable<CommandConsentRecord | null>;
}

/** The two identity questions consent asks. Both must be pure. */
export interface ConsentContext {
  /** True when the login is on the installation's trusted-author allowlist. */
  isTrustedAuthor(login: string): boolean;
  /** True for the bot's own account. The bot's own comments are never commands. */
  isSelf(login: string): boolean;
  /**
   * True when the account holds, now, the role required to opt a pull request
   * in. Decided on the stable account id. When the installation supplies no
   * role check, the allowlist answers: the account must be a trusted author.
   * Either way the bot's own account never opts a pull request in.
   */
  mayOptIn?(actor: ConsentGrant["actor"]): boolean;
}

const NOT_READ = unreadable("unreadable", "not read");

/**
 * Builds consent facts from a pull request that was just read. Pass the
 * `command` and `labelGrant` facts separately; each defaults to unreadable,
 * so that `command` consent cannot be granted by forgetting to read the
 * store, nor `label` consent by forgetting to ask who applied the label.
 */
export function consentFactsFrom(
  pr: Readable<PullRequest>,
  command: Readable<CommandConsentRecord | null> = NOT_READ,
  labelGrant: Readable<ConsentGrant | null> = NOT_READ,
): ConsentFacts {
  if (!pr.ok) {
    return {
      author: pr,
      labels: pr,
      labelGrant: pr,
      requestedReviewers: pr,
      headBranch: pr,
      command,
    };
  }
  return {
    author: readable(pr.value.author.login),
    labels: readable(pr.value.labels),
    labelGrant,
    requestedReviewers: readable(pr.value.requestedReviewers),
    headBranch: readable(pr.value.headBranch),
    command,
  };
}

/** The snapshot form of a decision's two flags. */
export function toConsentState(decision: ConsentDecision): ConsentState {
  return { granted: decision.granted, authorTrusted: decision.authorTrusted };
}

/**
 * The `PrSnapshot.consent` field for a decision. A decision that failed to
 * read stays unreadable, so the gate applies the consent predicate's
 * `onUnreadable` rule instead of mistaking "could not read" for "absent".
 */
export function toReadableConsent(decision: ConsentDecision): Readable<ConsentState> {
  if (decision.reason === "unreadable" || decision.reason === "rate-limited") {
    return unreadable(decision.reason, decision.detail);
  }
  return readable(toConsentState(decision));
}

import type { Account, DenyReason, Readable } from "./types.js";

/** `once`: at most one terse notice per actor per pull request. `silent`: never. */
export type DenialNoticeMode = "once" | "silent";

/** The effect kind under which a posted denial notice is recorded (`EffectStore` kind). */
export const DENIAL_NOTICE_EFFECT = "authz.denial-notice";

/**
 * The effect key for the one denial notice an actor can get on a pull
 * request: the stable account id, so renaming an account does not earn it
 * a second notice. Null when the account has no id; no notice is posted then.
 */
export function denialNoticeKey(account: Account): string | null {
  return account.id === "" ? null : account.id;
}

/** What the notice rule reads. */
export interface DenialNoticeInput {
  readonly reason: DenyReason;
  readonly mode: DenialNoticeMode;
  /** True when the refused actor is a bot or a listed bot identity. */
  readonly actorIsBot: boolean;
  /** Whether the pull request is opted in right now. */
  readonly optedIn: Readable<boolean>;
  /** Whether this actor already got a denial notice on this pull request. */
  readonly alreadyNoticed: Readable<boolean>;
}

/** Reasons that never produce a notice: there was no command, or answering would talk to a bot. */
const NEVER_NOTICED: readonly DenyReason[] = [
  "not-a-command",
  "bot-actor",
  "not-opted-in",
  "opt-in-unreadable",
];

/**
 * Decides whether a refused command gets a notice. Pure.
 *
 * Invariants: denial cannot be used to make Hail post repeatedly: an actor
 * gets at most one notice per pull request, and none in `silent` mode; a bot
 * is never answered, so two bots cannot feed each other; nothing is posted
 * on a pull request that is not positively opted in; and when it cannot be
 * told whether a notice was already posted, none is posted.
 */
export function decideDenialNotice(input: DenialNoticeInput): {
  post: boolean;
  why: "post" | "silent-mode" | "no-notice-reason" | "bot" | "no-consent" | "already-noticed";
} {
  if (input.mode !== "once") return { post: false, why: "silent-mode" };
  if (NEVER_NOTICED.includes(input.reason)) return { post: false, why: "no-notice-reason" };
  if (input.actorIsBot) return { post: false, why: "bot" };
  if (!input.optedIn.ok || !input.optedIn.value) return { post: false, why: "no-consent" };
  if (!input.alreadyNoticed.ok || input.alreadyNoticed.value) {
    return { post: false, why: "already-noticed" };
  }
  return { post: true, why: "post" };
}

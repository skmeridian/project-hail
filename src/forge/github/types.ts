import type { NormalisedPayload } from "../types.js";

/**
 * Additions the GitHub adapter makes to the shared forge contracts. Each one
 * is additive and optional, so code written against the shared types keeps
 * working; they are meant to move into `src/forge/types` and be deleted here.
 */

/**
 * The event payload the GitHub webhook source produces: the shared payload
 * plus a flag for events the bot caused itself.
 */
export interface GitHubEventPayload extends NormalisedPayload {
  /**
   * True when the account that caused the event is one of the bot's own
   * identities. The bot's own writes (a label, a comment, a push) must never
   * start work by themselves, so routing drops or records such an event
   * instead of acting on it. Absent means "not known to be self", never
   * "known to be someone else": the handler still re-reads before it acts.
   */
  readonly selfAuthored?: true;
}

/**
 * Reduces a login to the form used for self-comparison: lower-case, without
 * the `[bot]` suffix GitHub appends to App accounts in some places and not in
 * others. Two spellings of one account must compare equal, or a self-authored
 * event would slip through as foreign.
 */
export function canonicalLogin(login: string): string {
  return login
    .trim()
    .toLowerCase()
    .replace(/\[bot\]$/u, "");
}

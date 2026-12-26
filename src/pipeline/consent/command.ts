import { commandAuthors } from "../../forge/types.js";
import type { Comment, ConsentPolicy } from "../../forge/types.js";
import { mentionsTag } from "../../util/tags.js";
import type { CommandConsentRecord, ConsentContext } from "./types.js";
import { identified, mayOptIn } from "./types.js";

/** The `command` variant of the consent policy. */
export type CommandPolicy = Extract<ConsentPolicy, { mode: "command" }>;

/**
 * The consent command a comment body issues, or null. A tag counts only when
 * it opens a line of prose (not quoted, not in a code block). A body that
 * issues both tags means `off`: when the text is ambiguous, stopping wins.
 */
export function commandIn(policy: CommandPolicy, body: string): "on" | "off" | null {
  if (mentionsTag(body, policy.off)) return "off";
  if (mentionsTag(body, policy.on)) return "on";
  return null;
}

/** Why a trusted person's text gives no consent. Stable codes for the log. */
export type UnsureText = "hidden" | "editor-unknown" | "editor-not-trusted";

/**
 * Why a comment cannot speak for its trusted author, or null when it can. An
 * account with write access can change or hide a comment of anybody, and the
 * text then still stands under the author's name. Pure.
 *
 * Invariant: what grants is read narrowly. Only a comment that is shown, and
 * that nobody changed, or that an account which may opt in changed last, by
 * account id, passes.
 */
export function unsureText(comment: Comment, ctx: ConsentContext): UnsureText | null {
  if (comment.minimized === true) return "hidden";
  const writers = commandAuthors(comment);
  if (writers === null) return "editor-unknown";
  return writers.every((writer) => mayOptIn(ctx, writer)) ? null : "editor-not-trusted";
}

/** What the comments of a thread say about consent. */
export interface CommandConsentReading {
  /** The command in force, or null. */
  readonly record: CommandConsentRecord | null;
  /** The `on` comments of trusted authors, newer than the command in force, that did not count. */
  readonly refused: readonly { readonly commentId: string; readonly reason: UnsureText }[];
}

/** From when a consent command counts. See {@link deriveCommandConsent}. Pure. */
export function countsFrom(comment: Comment, state: "on" | "off"): string {
  const { createdAt, updatedAt, edited } = comment;
  const changed = state === "off" && edited !== false && updatedAt !== undefined;
  return changed && Date.parse(updatedAt) > Date.parse(createdAt) ? updatedAt : createdAt;
}

/**
 * Derives the command-consent state of a thread from its complete comment
 * list (oldest first, as `Comments.list` returns it). The newest command from
 * an account that may opt a pull request in decides; comments by anyone else,
 * and by the bot itself, are ignored however they are worded. Who may and who
 * is the bot is decided on the stable account id; a comment whose author the forge
 * reported without an id is ignored. Bodies are read as they are now, so
 * editing a command out of a comment withdraws it. An `on` gives consent only
 * in a text that is surely its author's ({@link unsureText}); an `off` counts in
 * any text, also a changed or a hidden one. An `off` that was edited
 * counts from its edit; an `on` always from its creation, so that no change to
 * an old comment can start again what a newer `off` stopped.
 *
 * The record is null when no command is in force. The caller must pass the whole
 * list: a truncated list could hide a later `off`.
 */
export function deriveCommandConsent(
  policy: CommandPolicy,
  threadKey: string,
  comments: readonly Comment[],
  ctx: ConsentContext,
): CommandConsentReading {
  const doubtful: { commentId: string; reason: UnsureText; at: number }[] = [];
  let current: CommandConsentRecord | null = null;
  let newest = Number.NEGATIVE_INFINITY;
  for (const comment of comments) {
    const author = identified(comment.author);
    if (author === null || !mayOptIn(ctx, author)) continue;
    const state = commandIn(policy, comment.body);
    if (state === null) continue;
    const at = countsFrom(comment, state);
    // Two of one time: the later one in the list, as the forge orders them. But times can have
    // whole seconds only, so an `on` has to be surely later than the `off` it ends.
    if (Date.parse(at) < newest) continue;
    if (state === "on" && current?.state === "off" && !(Date.parse(at) > newest)) continue;
    const reason = state === "on" ? unsureText(comment, ctx) : null;
    if (reason !== null) {
      doubtful.push({ commentId: comment.id, reason, at: Date.parse(at) });
      continue;
    }
    newest = Date.parse(at);
    current = {
      threadKey,
      state,
      by: author.login,
      byId: author.id,
      commentId: comment.id,
      at,
    };
  }
  const refused = doubtful.filter((one) => one.at >= newest);
  return {
    record: current,
    refused: refused.map(({ commentId, reason }) => ({ commentId, reason })),
  };
}
